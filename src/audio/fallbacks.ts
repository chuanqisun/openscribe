import type { AudioBackendName, AudioDevice } from "../core/types.ts";
import {
  commandExists,
  runTextCommand,
  spawnRawPcmCapture,
  type AudioBackend,
  type AudioCaptureSession,
  type CaptureOptions,
} from "./backend.ts";
import { PipeWireAudioBackend } from "./pipewire.ts";

/** PulseAudio fallback backend (`pactl` + `parecord`). */
export class PulseAudioBackend implements AudioBackend {
  readonly name = "pulseaudio" as const;

  async isAvailable(): Promise<boolean> {
    if (!commandExists("pactl") || !commandExists("parecord")) return false;
    try {
      await runTextCommand(["pactl", "info"]);
      return true;
    } catch {
      return false;
    }
  }

  async listDevices(): Promise<AudioDevice[]> {
    const [defaultSrc, sourcesRaw] = await Promise.all([
      runTextCommand(["pactl", "get-default-source"]).catch(() => ""),
      runTextCommand(["pactl", "-f", "json", "list", "sources"]),
    ]);
    const parsed = JSON.parse(sourcesRaw) as Array<{
      name?: string;
      description?: string;
      state?: string;
    }>;

    return parsed
      .filter((s) => s.name && !s.name.endsWith(".monitor"))
      .map((s) => ({
        id: s.name!,
        label: s.description || s.name!,
        isDefault: s.name === defaultSrc,
        state: s.state?.toLowerCase(),
        backend: "pulseaudio" as const,
      }))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.label.localeCompare(b.label));
  }

  startCapture(options: CaptureOptions): AudioCaptureSession {
    const args = [
      "parecord",
      "--raw",
      `--rate=${options.sampleRate}`,
      "--channels=1",
      "--format=s16le",
      "--latency-msec=20",
      "--client-name=OpenScribe",
    ];
    if (options.deviceId && options.deviceId !== "default") {
      args.push("-d", options.deviceId);
    }
    return spawnRawPcmCapture(args, options);
  }
}

/** ALSA last-resort fallback backend (`arecord`). */
export class AlsaAudioBackend implements AudioBackend {
  readonly name = "alsa" as const;

  async isAvailable(): Promise<boolean> {
    return commandExists("arecord");
  }

  async listDevices(): Promise<AudioDevice[]> {
    const devices: AudioDevice[] = [
      { id: "default", label: "System Default (ALSA)", isDefault: true, backend: "alsa" },
    ];
    try {
      const out = await runTextCommand(["arecord", "-l"]);
      const re = /^card\s+(\d+):\s+[^[]+\[([^\]]+)\],\s+device\s+(\d+):\s+[^[]+\[([^\]]+)\]/gm;
      let match: RegExpExecArray | null;
      while ((match = re.exec(out)) !== null) {
        devices.push({
          id: `plughw:${match[1]},${match[3]}`,
          label: `${match[2]} — ${match[4]}`,
          isDefault: false,
          backend: "alsa",
        });
      }
    } catch {}
    return devices;
  }

  startCapture(options: CaptureOptions): AudioCaptureSession {
    const dev = options.deviceId && options.deviceId !== "default" ? options.deviceId : "default";
    return spawnRawPcmCapture(
      [
        "arecord",
        "-D",
        dev,
        "-f",
        "S16_LE",
        "-r",
        String(options.sampleRate),
        "-c",
        "1",
        "-t",
        "raw",
        "-q",
        "--buffer-time=40000",
        "--period-time=20000",
      ],
      options,
    );
  }
}

/** Auto-probes the running Linux audio stack: PipeWire -> PulseAudio -> ALSA. */
export async function probeAudioBackend(
  preferred: "auto" | AudioBackendName = "auto",
): Promise<AudioBackend | null> {
  const candidates: AudioBackend[] = [
    new PipeWireAudioBackend(),
    new PulseAudioBackend(),
    new AlsaAudioBackend(),
  ];

  if (preferred !== "auto") {
    const match = candidates.find((b) => b.name === preferred);
    if (match && (await match.isAvailable())) return match;
  }

  for (const backend of candidates) {
    if (await backend.isAvailable()) return backend;
  }
  return null;
}
