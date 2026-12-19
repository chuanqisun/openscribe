import { runCommand } from "../core/paths.ts";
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
  return Math.min(1, Math.pow(Math.sqrt(sumSq / sampleCount) * 3.2, 0.75));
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

/** Spawns a raw S16_LE PCM recorder CLI, re-chunks stdout, and reports unexpected exits. */
export function spawnRawPcmCapture(args: string[], options: CaptureOptions): AudioCaptureSession {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const chunker = new PcmChunker(options.sampleRate, options.chunkMs);
  let stopped = false;
  let aborted = false;

  const readLoop = (async () => {
    const reader = proc.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || aborted) break;
        if (value?.byteLength) chunker.push(value, options.onChunk);
      }
    } catch (err) {
      if (!stopped && !aborted) {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      if (!aborted) chunker.flush(options.onChunk);
      reader.releaseLock();
    }

    const exitCode = await proc.exited;
    if (!stopped && !aborted && exitCode !== 0) {
      const errText = await new Response(proc.stderr).text().catch(() => "");
      options.onError?.(new Error(`${args[0]} exited unexpectedly (${exitCode}): ${errText.trim()}`));
    }
  })();

  return {
    async stop() {
      if (stopped || aborted) return;
      stopped = true;
      try {
        proc.kill("SIGTERM");
      } catch {}
      await readLoop;
    },
    abort() {
      if (aborted) return;
      aborted = true;
      stopped = true;
      try {
        proc.kill("SIGKILL");
      } catch {}
    },
  };
}

export function commandExists(bin: string): boolean {
  return Bun.which(bin) !== null;
}

export async function runTextCommand(cmd: string[]): Promise<string> {
  const res = await runCommand(cmd);
  if (!res.ok) throw new Error(`${cmd[0]} exited with ${res.code}: ${res.stderr}`);
  return res.stdout;
}
