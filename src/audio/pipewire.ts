import type { AudioDevice } from "../core/types.ts";
import {
  PcmChunker,
  commandExists,
  runTextCommand,
  type AudioBackend,
  type AudioCaptureSession,
  type CaptureOptions,
} from "./backend.ts";

interface PwDumpNode {
  id: number;
  type: string;
  props?: Record<string, unknown>;
  info?: {
    state?: string;
    props?: Record<string, unknown>;
  };
  metadata?: Array<{
    key?: string;
    value?: { name?: string } | string;
  }>;
}

export function parsePipeWireDump(rawJson: string): AudioDevice[] {
  const objects = JSON.parse(rawJson) as PwDumpNode[];

  let defaultSourceName: string | null = null;
  for (const obj of objects) {
    if (
      obj.type === "PipeWire:Interface:Metadata" &&
      obj.props?.["metadata.name"] === "default" &&
      Array.isArray(obj.metadata)
    ) {
      const live = obj.metadata.find((m) => m.key === "default.audio.source");
      const configured = obj.metadata.find((m) => m.key === "default.configured.audio.source");
      const chosen = live ?? configured;
      if (chosen?.value && typeof chosen.value === "object" && typeof chosen.value.name === "string") {
        defaultSourceName = chosen.value.name;
      }
      break;
    }
  }

  const devices: AudioDevice[] = [];
  for (const obj of objects) {
    if (obj.type !== "PipeWire:Interface:Node") continue;
    const props = obj.info?.props;
    if (!props) continue;

    const mediaClass = props["media.class"];
    if (mediaClass !== "Audio/Source" && mediaClass !== "Audio/Source/Virtual") continue;

    const nodeName = typeof props["node.name"] === "string" ? props["node.name"] : "";
    if (!nodeName || nodeName.endsWith(".monitor")) continue;
    if (props["node.monitor"] === true || props["stream.capture.sink"] === true) continue;

    const label =
      (typeof props["node.description"] === "string" && props["node.description"]) ||
      (typeof props["node.nick"] === "string" && props["node.nick"]) ||
      nodeName;

    devices.push({
      id: nodeName,
      label,
      isDefault: defaultSourceName === nodeName,
      state: obj.info?.state,
      backend: "pipewire",
    });
  }

  // Sort default first, then alphabetically by friendly label.
  devices.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.label.localeCompare(b.label));
  return devices;
}

/**
 * PipeWire audio backend:
 * - Enumeration via `pw-dump` (~27 ms, zero native C++ bindings)
 * - Low-latency capture via `pw-record --container=raw` (~19 ms cold start,
 *   libsndfile unbuffered write(fd), verified S16_LE 0-byte header).
 */
export class PipeWireAudioBackend implements AudioBackend {
  readonly name = "pipewire" as const;

  async isAvailable(): Promise<boolean> {
    if (!(await commandExists("pw-record")) || !(await commandExists("pw-dump"))) {
      return false;
    }
    try {
      await runTextCommand(["pw-dump", "Metadata"]);
      return true;
    } catch {
      return false;
    }
  }

  async listDevices(): Promise<AudioDevice[]> {
    const raw = await runTextCommand(["pw-dump"]);
    return parsePipeWireDump(raw);
  }

  startCapture(options: CaptureOptions): AudioCaptureSession {
    const args = [
      "pw-record",
      "--container=raw",
      `--rate=${options.sampleRate}`,
      "--channels=1",
      "--format=s16",
      "--latency=20ms",
      "-P",
      '{ application.name="OpenScribe" node.description="OpenScribe Dictation" }',
    ];

    if (options.deviceId && options.deviceId !== "default") {
      args.push(`--target=${options.deviceId}`);
    }
    args.push("-");

    const proc = Bun.spawn(args, {
      stdout: "pipe",
      stderr: "pipe",
    });

    const chunker = new PcmChunker(options.sampleRate, options.chunkMs);
    let stopped = false;
    let aborted = false;

    const readLoop = (async () => {
      const reader = proc.stdout.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (aborted) break;
          if (value && value.byteLength > 0) {
            chunker.push(value, options.onChunk);
          }
        }
      } catch (err) {
        if (!stopped && !aborted) {
          options.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        if (!aborted) {
          chunker.flush(options.onChunk);
        }
        reader.releaseLock();
      }

      const exitCode = await proc.exited;
      if (!stopped && !aborted && exitCode !== 0) {
        const errText = await new Response(proc.stderr).text().catch(() => "");
        options.onError?.(new Error(`pw-record exited unexpectedly (${exitCode}): ${errText.trim()}`));
      }
    })();

    return {
      async stop() {
        if (stopped || aborted) return;
        stopped = true;
        try {
          proc.kill("SIGTERM");
        } catch {
          // Process already exited
        }
        await readLoop;
      },
      abort() {
        if (aborted) return;
        aborted = true;
        stopped = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already exited
        }
      },
    };
  }
}
