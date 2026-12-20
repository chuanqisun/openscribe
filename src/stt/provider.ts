import type { CommitStrategy, DictationMetrics } from "../core/types.ts";

export interface PushStreamHandle {
  stream: ReadableStream<Uint8Array>;
  push(chunk: Uint8Array): void;
  close(): void;
  abort(reason?: unknown): void;
  getBufferedBytes(): number;
}

/** Single-stream pull-based ReadableStream with exact `maxBufferedBytes` pre-connect cap. */
export function createPushStream(maxBufferedBytes = 16000 * 2 * 15): PushStreamHandle {
  const queue: Uint8Array[] = [];
  let head = 0;
  let queuedBytes = 0;
  let closed = false;
  let abortReason: unknown = null;
  let waitingCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(ctrl) {
        if (head < queue.length) {
          const chunk = queue[head++]!;
          queuedBytes -= chunk.byteLength;
          if (head > 32 && head * 2 >= queue.length) {
            queue.splice(0, head);
            head = 0;
          }
          ctrl.enqueue(chunk);
        } else if (abortReason !== null) ctrl.error(abortReason);
        else if (closed) ctrl.close();
        else waitingCtrl = ctrl;
      },
      cancel() {
        waitingCtrl = null;
      },
    },
    { highWaterMark: 0 },
  );

  return {
    stream,
    push(chunk) {
      if (closed || !chunk.byteLength) return;
      if (waitingCtrl) {
        const ctrl = waitingCtrl;
        waitingCtrl = null;
        ctrl.enqueue(chunk);
        return;
      }
      if (queuedBytes + chunk.byteLength > maxBufferedBytes) return;
      queue.push(chunk);
      queuedBytes += chunk.byteLength;
    },
    close() {
      if (closed) return;
      closed = true;
      const ctrl = waitingCtrl;
      waitingCtrl = null;
      try { ctrl?.close(); } catch {}
    },
    abort(reason) {
      if (closed) return;
      closed = true;
      abortReason = reason ?? new Error("Audio stream aborted");
      queue.length = head = queuedBytes = 0;
      const ctrl = waitingCtrl;
      waitingCtrl = null;
      try { ctrl?.error(abortReason); } catch {}
    },
    getBufferedBytes: () => queuedBytes,
  };
}

export interface TranscribeStreamOptions {
  apiKey: string;
  audioStream: ReadableStream<Uint8Array>;
  sampleRate: number;
  commitStrategy: CommitStrategy;
  keepaliveIntervalMs?: number;
  signal?: AbortSignal;
  /** Emits only the currently unsettled interim text (empty string when cleared/committed). */
  onPartial?: (unsettledText: string) => void;
  onCommittedSegment?: (segmentText: string) => void;
  onTranscriptUpdate?: (fullTranscript: string) => void;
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
