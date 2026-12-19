import type { CommitStrategy, DictationMetrics } from "../core/types.ts";

export interface PushStreamHandle {
  stream: ReadableStream<Uint8Array>;
  push(chunk: Uint8Array): void;
  close(): void;
  abort(reason?: unknown): void;
  getBufferedBytes(): number;
}

/**
 * Push-based ReadableStream (adapted from chuanqisun/code/half-duplex-transcription)
 * enabling immediate T=0 ms audio capture & pre-connection buffering before the
 * STT WebSocket finishes connecting.
 */
export function createPushStream(maxBufferedBytes = 16000 * 2 * 15): PushStreamHandle {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let queuedBytes = 0;

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });

  // Wrap reader accounting transparently via a TransformStream so we know queue depth.
  const tracked = new ReadableStream<Uint8Array>({
    async start(outCtrl) {
      const reader = stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            outCtrl.close();
            break;
          }
          queuedBytes = Math.max(0, queuedBytes - value.byteLength);
          outCtrl.enqueue(value);
        }
      } catch (err) {
        outCtrl.error(err);
      } finally {
        reader.releaseLock();
      }
    },
  });

  return {
    stream: tracked,
    push(chunk: Uint8Array) {
      if (closed || !chunk.byteLength) return;
      if (queuedBytes + chunk.byteLength > maxBufferedBytes) {
        // Hard cap pre-buffer to prevent unbounded memory growth if offline.
        return;
      }
      queuedBytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        controller.close();
      } catch {}
    },
    abort(reason?: unknown) {
      if (closed) return;
      closed = true;
      try {
        controller.error(reason ?? new Error("Audio stream aborted"));
      } catch {}
    },
    getBufferedBytes() {
      return queuedBytes;
    },
  };
}

export interface TranscribeStreamOptions {
  apiKey: string;
  audioStream: ReadableStream<Uint8Array>;
  sampleRate: number;
  commitStrategy: CommitStrategy;
  keepaliveIntervalMs?: number;
  signal?: AbortSignal;
  onState?: (state: string) => void;
  /** Fired with (joinedPreviewText, unsettledPartialOnly). */
  onPartial?: (partialText: string, unsettledOnly?: string) => void;
  /** Fired for each committed segment (enables incremental typing in hands-free mode). */
  onCommittedSegment?: (segmentText: string) => void;
  onMetrics?: (metrics: Partial<DictationMetrics>) => void;
}

export interface TranscribeResult {
  text: string;
  segments: string[];
  connectMs: number | null;
  flushToCommitMs: number | null;
  bytesTransmitted: number;
  chunksSent: number;
}

export interface SttProvider {
  readonly id: string;
  transcribeStream(options: TranscribeStreamOptions): Promise<TranscribeResult>;
}
