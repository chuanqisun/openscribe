import type { AudioDevice } from "../core/types.ts";
import {
  commandExists,
  runTextCommand,
  spawnRawPcmCapture,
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
      const chosen =
        obj.metadata.find((m) => m.key === "default.audio.source") ??
        obj.metadata.find((m) => m.key === "default.configured.audio.source");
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
    if (!commandExists("pw-record") || !commandExists("pw-dump")) return false;
    try {
      await runTextCommand(["pw-dump", "Metadata"]);
      return true;
    } catch {
      return false;
    }
  }

  async listDevices(): Promise<AudioDevice[]> {
    return parsePipeWireDump(await runTextCommand(["pw-dump"]));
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
    return spawnRawPcmCapture(args, options);
  }
}
