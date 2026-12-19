import type { ElevenLabsConfig } from "../core/types.ts";
import type { SttProvider, TranscribeResult, TranscribeStreamOptions } from "./provider.ts";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (
  url: string,
  options?: { headers?: Record<string, string> },
) => WebSocketLike;

export interface ScribeWordToken {
  text?: string;
  type?: string;
  speaker_id?: string | null;
}

const WS_OPEN = 1;
const WS_CONNECTING = 0;

function bytesToBase64(bytes: Uint8Array): string {
  return bytes.toBase64();
}

function defaultWebSocketFactory(
  url: string,
  options?: { headers?: Record<string, string> },
): WebSocketLike {
  // Bun's native WebSocket supports custom upgrade headers (`xi-api-key`),
  // skipping the single-use-token HTTP roundtrip required by browsers.
  const WS = WebSocket as unknown as new (
    url: string,
    opts?: { headers?: Record<string, string> },
  ) => WebSocketLike;
  return options?.headers ? new WS(url, options) : new WS(url);
}

/**
 * Finds the first speaker_id associated with an actual spoken word token.
 */
export function findFirstSpeakerId(words: ScribeWordToken[]): string | null {
  for (const w of words) {
    if (!w.speaker_id) continue;
    if (w.type === "spacing" || w.type === "audio_event") continue;
    if (w.text?.trim()) return w.speaker_id;
  }
  return null;
}

/**
 * Extracts clean text spoken ONLY by `lockedSpeakerId` from ElevenLabs Scribe v3
 * `words[]` tokens, preserving spacing within contiguous runs and inserting a
 * single space between separated runs if another speaker interjected.
 */
export function extractSpeakerText(
  words: ScribeWordToken[],
  lockedSpeakerId: string | null,
): string {
  if (!lockedSpeakerId || !words.length) return "";
  const hasExplicitSpacing = words.some((w) => w.type === "spacing");
  let out = "";
  let inLockedRun = false;

  for (const w of words) {
    if (w.type === "audio_event") continue;
    if (w.type === "spacing") {
      if (inLockedRun && w.speaker_id === lockedSpeakerId && w.text) {
        out += w.text;
      }
      continue;
    }

    const token = w.text ?? "";
    if (!token.trim()) continue;

    if (w.speaker_id === lockedSpeakerId) {
      if (out.length > 0 && !/\s$/.test(out) && (!hasExplicitSpacing || !inLockedRun)) {
        out += " ";
      }
      out += hasExplicitSpacing ? token : token.trim();
      inLockedRun = true;
    } else {
      inLockedRun = false;
    }
  }

  return out.trim();
}

/**
 * High-performance ElevenLabs Scribe v3 Live WebSocket driver, adapted from
 * https://github.com/chuanqisun/code/tree/master/half-duplex-transcription:
 *
 * 1. Connects in parallel with T=0 ms mic capture (audio buffers in ReadableStream).
 * 2. Authenticates directly via `xi-api-key` upgrade header (or optional single-use token).
 * 3. Drains pre-connection buffered PCM on `session_started`, then streams live chunks.
 * 4. Uses 1-chunk lookbehind (`held`) so stopping the stream flushes every remaining
 *    byte and attaches `commit: true` directly to the final audio chunk.
 * 5. Emits `onCommittedSegment` immediately as segments finalize so live text flushes
 *    straight into the focused input box during dictation.
 * 6. Optional Speaker Lock (`diarize=true`): locks onto the first speaker detected in
 *    `diarized_transcript`, tracks `speakers_merged` re-IDs, and emits only that speaker.
 */
export class ElevenLabsScribeProvider implements SttProvider {
  readonly id = "elevenlabs_scribe_v3_live";
  private config: ElevenLabsConfig;
  private readonly wsFactory: WebSocketFactory;
  private readonly wsBaseUrlOverride?: string;

  constructor(
    config: ElevenLabsConfig,
    deps?: { wsFactory?: WebSocketFactory; wsBaseUrlOverride?: string },
  ) {
    this.config = { ...config };
    this.wsFactory = deps?.wsFactory ?? defaultWebSocketFactory;
    this.wsBaseUrlOverride = deps?.wsBaseUrlOverride;
  }

  updateConfig(config: ElevenLabsConfig): void {
    this.config = { ...config };
  }

  async transcribeStream(options: TranscribeStreamOptions): Promise<TranscribeResult> {
    const startTs = performance.now();
    const {
      apiKey,
      audioStream,
      sampleRate,
      commitStrategy,
      keepaliveIntervalMs,
      signal,
      onState,
      onPartial,
      onCommittedSegment,
      onMetrics,
    } = options;

    if (!apiKey.trim()) {
      throw new Error("ElevenLabs API key is not configured.");
    }

    const speakerLock = Boolean(this.config.speakerLock);
    const params = new URLSearchParams({
      model_id: this.config.modelId || "scribe_v3_live",
      audio_format: `pcm_${sampleRate}`,
      commit_strategy: commitStrategy,
    });

    const langs = this.config.language
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (langs.length > 0) {
      params.set("language_code", langs[0]!);
      for (const secondary of langs.slice(1)) {
        params.append("secondary_languages", secondary);
      }
    }
    if (speakerLock) {
      params.set("diarize", "true");
    }
    if (this.config.noVerbatim) {
      params.set("no_verbatim", "true");
    }
    if (keepaliveIntervalMs && keepaliveIntervalMs >= 500 && keepaliveIntervalMs <= 10000) {
      params.set("keepalive_interval_ms", String(Math.round(keepaliveIntervalMs)));
    }
    for (const term of this.config.keyterms) {
      if (term.trim()) params.append("keyterms", term.trim());
    }

    let wsHeaders: Record<string, string> | undefined;
    const host = this.config.endpoint.replace(/^https?:\/\//i, "").replace(/\/+$/, "");

    if (this.config.authMode === "token" && !this.wsBaseUrlOverride) {
      onState?.("fetching_token");
      const resp = await fetch(`https://${host}/v1/single-use-token/realtime_scribe`, {
        method: "POST",
        headers: { "xi-api-key": apiKey.trim() },
        signal,
      });
      if (!resp.ok) {
        throw new Error(`ElevenLabs token HTTP ${resp.status}: ${await resp.text()}`);
      }
      const data = (await resp.json()) as { token?: string };
      if (!data.token) throw new Error("ElevenLabs single-use token response missing token");
      params.set("token", data.token);
    } else {
      wsHeaders = { "xi-api-key": apiKey.trim() };
    }

    const baseWs = this.wsBaseUrlOverride ?? `wss://${host}/v1/speech-to-text/realtime`;
    const wsUrl = `${baseWs}?${params.toString()}`;

    onState?.("connecting");
    const ws = this.wsFactory(wsUrl, wsHeaders ? { headers: wsHeaders } : undefined);

    let markReady!: () => void;
    const ready = new Promise<void>((r) => (markReady = r));

    let settled = false;
    let connectMs: number | null = null;
    let commitSentAt: number | null = null;
    let flushToCommitMs: number | null = null;
    let bytesTransmitted = 0;
    let chunksSent = 0;

    const segments: string[] = [];
    const diarizedDone = new Set<number>();
    let lockedSpeakerId: string | null = null;
    let awaitingDiarizeIndex: number | null = null;
    let partialText = "";
    let commitSent = false;
    let held: Uint8Array | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const renderJoined = (includePartial: boolean): string =>
      [...segments, includePartial ? partialText : ""]
        .map((s) => s.trim())
        .filter(Boolean)
        .join(" ");

    const emitFinalSegment = (segText: string) => {
      const cleaned = segText.trim();
      if (!cleaned) return;
      segments.push(cleaned);
      onCommittedSegment?.(cleaned);
    };

    const sendChunk = (bytes: Uint8Array, commit: boolean): number => {
      const payload = {
        message_type: "input_audio_chunk",
        audio_base_64: bytes.byteLength ? bytesToBase64(bytes) : "",
        commit,
        sample_rate: sampleRate,
      };
      ws.send(JSON.stringify(payload));
      chunksSent++;
      bytesTransmitted += bytes.byteLength;
      onMetrics?.({ bytesTransmitted, chunksSent });
      return bytes.byteLength;
    };

    let onAbortRef: (() => void) | null = null;
    const resultPromise = new Promise<TranscribeResult>((resolve, reject) => {
      const finish = (finalText: string) => {
        if (settled) return;
        settled = true;
        if (commitSentAt !== null && flushToCommitMs === null) {
          flushToCommitMs = Math.round(performance.now() - commitSentAt);
          onMetrics?.({ flushToCommitMs });
        }
        resolve({
          text: finalText.trim(),
          segments: [...segments],
          connectMs,
          flushToCommitMs,
          bytesTransmitted,
          chunksSent,
        });
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      onAbortRef = () => fail(new Error("Transcription aborted"));
      signal?.addEventListener("abort", onAbortRef, { once: true });

      ws.onmessage = (ev) => {
        try {
          const raw =
            typeof ev.data === "string"
              ? ev.data
              : new TextDecoder().decode(ev.data as ArrayBuffer);
          const msg = JSON.parse(raw) as Record<string, unknown>;
          const msgType = typeof msg.message_type === "string" ? msg.message_type : "";

          switch (msgType) {
            case "session_started": {
              connectMs = Math.round(performance.now() - startTs);
              onMetrics?.({ connectMs });
              markReady();
              return;
            }
            case "partial_transcript": {
              if (speakerLock && Array.isArray(msg.words) && msg.words.length > 0) {
                const words = msg.words as ScribeWordToken[];
                const previewSpeaker = lockedSpeakerId ?? findFirstSpeakerId(words);
                partialText = previewSpeaker ? extractSpeakerText(words, previewSpeaker) : "";
              } else {
                partialText = typeof msg.text === "string" ? msg.text : "";
              }
              onPartial?.(renderJoined(true), partialText);
              return;
            }
            case "committed_transcript":
            case "committed_transcript_with_timestamps": {
              const segText = typeof msg.text === "string" ? msg.text.trim() : "";
              const idx = typeof msg.segment_index === "number" ? msg.segment_index : segments.length;
              partialText = "";

              if (!speakerLock) {
                emitFinalSegment(segText);
                onPartial?.(renderJoined(false), "");
                if (commitSent) {
                  finish(renderJoined(false));
                }
                return;
              }

              // Speaker Lock enabled: wait for matching `diarized_transcript` to filter by first speaker.
              // If the committed segment is completely empty (e.g., silence), finish cleanly when committing.
              if (!segText) {
                onPartial?.(renderJoined(false), "");
                if (commitSent) {
                  finish(renderJoined(false));
                }
                return;
              }

              if (commitSent) {
                if (diarizedDone.has(idx)) {
                  finish(renderJoined(false));
                } else {
                  awaitingDiarizeIndex = idx;
                }
              }
              return;
            }
            case "diarized_transcript": {
              if (!speakerLock) return;
              const idx = typeof msg.segment_index === "number" ? msg.segment_index : diarizedDone.size;
              diarizedDone.add(idx);
              const words = Array.isArray(msg.words) ? (msg.words as ScribeWordToken[]) : [];

              if (!lockedSpeakerId) {
                lockedSpeakerId = findFirstSpeakerId(words);
              }

              const filtered = lockedSpeakerId
                ? extractSpeakerText(words, lockedSpeakerId)
                : "";
              emitFinalSegment(filtered);
              onPartial?.(renderJoined(false), "");

              if (commitSent && awaitingDiarizeIndex !== null && idx >= awaitingDiarizeIndex) {
                finish(renderJoined(false));
              }
              return;
            }
            case "speakers_merged": {
              if (
                speakerLock &&
                lockedSpeakerId &&
                typeof msg.from_speaker_id === "string" &&
                typeof msg.to_speaker_id === "string" &&
                lockedSpeakerId === msg.from_speaker_id
              ) {
                lockedSpeakerId = msg.to_speaker_id;
              }
              return;
            }
            case "speaker_names":
            case "eager_end_of_turn":
            case "turn_resumed":
            case "keyterms_updated":
            case "keyterms_update_rejected":
            case "warning":
              return;
            default: {
              if (msg.error || msgType === "error" || msgType.endsWith("_error")) {
                fail(`${msgType || "error"}: ${String(msg.error ?? JSON.stringify(msg))}`);
              }
            }
          }
        } catch (err) {
          fail(err);
        }
      };

      ws.onerror = () => fail("ElevenLabs WebSocket error");
      ws.onclose = (ev) => {
        if (!settled) {
          if (commitSent && (segments.length > 0 || speakerLock)) {
            finish(renderJoined(false));
          } else {
            fail(`WebSocket closed before commit (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})`);
          }
        }
      };

      // Expose finish trigger for auto-commit settle timer
      (ws as unknown as { __finish?: (t: string) => void }).__finish = finish;
    });

    // Avoid unhandled rejection noise if stream loop exits first.
    resultPromise.catch(() => {});

    const reader = audioStream.getReader();
    try {
      await Promise.race([ready, resultPromise]);
      if (settled) return await resultPromise;

      onState?.("streaming");
      let totalInputBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (settled || ws.readyState !== WS_OPEN) break;
        if (!value || !value.byteLength) continue;

        totalInputBytes += value.byteLength;
        // 1-chunk lookbehind: send previous chunk now, hold latest chunk for commit:true.
        if (held) {
          sendChunk(held, false);
        }
        held = value;
      }

      if (settled || ws.readyState !== WS_OPEN) {
        return await resultPromise;
      }

      if (totalInputBytes === 0) {
        return {
          text: "",
          segments: [],
          connectMs,
          flushToCommitMs: 0,
          bytesTransmitted: 0,
          chunksSent: 0,
        };
      }

      // Flush final held chunk with commit: true
      commitSent = true;
      commitSentAt = performance.now();
      onState?.("committing");
      sendChunk(held ?? new Uint8Array(0), true);
      held = null;

      // Safety fallback for auto-commit strategies (turn_prediction / vad) or silent/filtered commits
      const settleMs =
        commitStrategy === "manual"
          ? 6000
          : partialText.trim() || awaitingDiarizeIndex !== null
            ? 2500
            : 450;
      settleTimer = setTimeout(() => {
        if (partialText.trim()) {
          const leftover = partialText.trim();
          partialText = "";
          emitFinalSegment(leftover);
          onPartial?.(renderJoined(false), "");
        }
        const finishFn = (ws as unknown as { __finish?: (t: string) => void }).__finish;
        finishFn?.(renderJoined(false));
      }, settleMs);

      return await resultPromise;
    } finally {
      if (settleTimer) clearTimeout(settleTimer);
      if (onAbortRef) signal?.removeEventListener("abort", onAbortRef);
      try {
        reader.releaseLock();
      } catch {}
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
        ws.close(1000, "done");
      }
    }
  }
}
