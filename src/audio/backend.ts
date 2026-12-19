import type { AudioBackendName, AudioDevice } from "../core/types.ts";

export interface CaptureOptions {
  deviceId: string; // "default" or stable AudioDevice.id
  sampleRate: number;
  chunkMs: number;
  onChunk: (pcm16le: Uint8Array, rms: number) => void;
  onError?: (err: Error) => void;
}

export interface AudioCaptureSession {
  /** Stops capture gracefully, flushing any buffered tail frames before resolving. */
  stop(): Promise<void>;
  /** Aborts capture immediately without waiting for trailing flush. */
  abort(): void;
}

export interface AudioBackend {
  readonly name: AudioBackendName;
  isAvailable(): Promise<boolean>;
  listDevices(): Promise<AudioDevice[]>;
  startCapture(options: CaptureOptions): AudioCaptureSession;
}

/** Computes normalized RMS amplitude (0.0 .. 1.0) for signed 16-bit LE mono PCM. */
export function computePcm16Rms(bytes: Uint8Array): number {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = view.getInt16(i * 2, true) / 32768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  // Apply gentle speech curve so normal speaking volume fills ~30-80% of meter.
  return Math.min(1, Math.pow(rms * 3.2, 0.75));
}

/**
 * Re-chunks arbitrary-sized stdout reads from pw-record/parecord/arecord into
 * exact PCM frame boundaries (aligned to 2-byte s16 samples) and flushes the
 * remainder on close so no trailing audio is lost.
 */
export class PcmChunker {
  private readonly targetBytes: number;
  private carry = new Uint8Array(0);

  constructor(sampleRate: number, chunkMs: number) {
    const raw = Math.max(320, Math.round((sampleRate * 2 * chunkMs) / 1000));
    this.targetBytes = raw - (raw % 2);
  }

  push(data: Uint8Array, emit: (chunk: Uint8Array, rms: number) => void): void {
    if (!data.byteLength) return;
    let buf: Uint8Array;
    if (this.carry.byteLength > 0) {
      buf = new Uint8Array(this.carry.byteLength + data.byteLength);
      buf.set(this.carry);
      buf.set(data, this.carry.byteLength);
    } else {
      buf = data;
    }

    let offset = 0;
    while (buf.byteLength - offset >= this.targetBytes) {
      const slice = buf.slice(offset, offset + this.targetBytes);
      emit(slice, computePcm16Rms(slice));
      offset += this.targetBytes;
    }

    this.carry = offset < buf.byteLength ? buf.slice(offset) : new Uint8Array(0);
  }

  flush(emit: (chunk: Uint8Array, rms: number) => void): void {
    const aligned = this.carry.byteLength - (this.carry.byteLength % 2);
    if (aligned > 0) {
      const tail = this.carry.slice(0, aligned);
      emit(tail, computePcm16Rms(tail));
    }
    this.carry = new Uint8Array(0);
  }
}

export async function commandExists(bin: string): Promise<boolean> {
  return Bun.which(bin) !== null;
}

export async function runTextCommand(cmd: string[]): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`${cmd[0]} exited with ${exitCode}: ${stderr.trim()}`);
  }
  return stdout;
}
