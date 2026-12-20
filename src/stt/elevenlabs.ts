import { needsLeadingSpace } from "../core/format.ts";
import type { ElevenLabsConfig, SpeakerMode } from "../core/types.ts";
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

export interface SpeakerRun {
  speakerId: string | null;
  text: string;
}

interface FormatCursor {
  hasOutput: boolean;
  speakerId: string | null;
  tail: string;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const utf8Decoder = new TextDecoder();

function defaultWebSocketFactory(
  url: string,
  options?: { headers?: Record<string, string> },
): WebSocketLike {
  const WS = WebSocket as unknown as new (
    url: string,
    opts?: { headers?: Record<string, string> },
  ) => WebSocketLike;
  return options?.headers ? new WS(url, options) : new WS(url);
}

/** Finds the first speaker_id associated with an actual spoken word token. */
export function findFirstSpeakerId(words: ScribeWordToken[]): string | null {
  for (const w of words) {
    if (w.speaker_id && w.type !== "spacing" && w.type !== "audio_event" && w.text?.trim()) {
      return w.speaker_id;
    }
  }
  return null;
}

/** Formats a speaker ID into an inferred name (if known) or friendly 1-based label. */
export function formatSpeakerLabel(
  speakerId: string | null,
  speakerNames: Record<string, string>,
): string {
  if (!speakerId) return "Speaker";
  const inferred = speakerNames[speakerId]?.trim();
  if (inferred) return inferred;
  const match = speakerId.match(/^speaker_(\d+)$/i);
  return match ? `Speaker ${Number(match[1]) + 1}` : speakerId;
}

/**
 * Splits ElevenLabs Scribe v3 `words[]` tokens into contiguous same-speaker runs,
 * filtering `audio_event` tokens and preserving clean intra-speaker spacing.
 */
export function extractSpeakerRuns(
  words: ScribeWordToken[],
  fallbackText?: string,
): SpeakerRun[] {
  const runs: SpeakerRun[] = [];
  if (words.length > 0) {
    const hasExplicitSpacing = words.some((w) => w.type === "spacing");
    let pendingSpace = "";

    for (const w of words) {
      if (w.type === "audio_event") continue;
      if (w.type === "spacing") {
        if (w.text) pendingSpace = w.text;
        continue;
      }
      const raw = w.text ?? "";
      if (!raw.trim()) continue;
      const tok = hasExplicitSpacing ? raw : raw.trim();
      const speakerId = typeof w.speaker_id === "string" && w.speaker_id.trim()
        ? w.speaker_id.trim()
        : null;
      const last = runs[runs.length - 1];

      if (last && last.speakerId === speakerId) {
        last.text += (hasExplicitSpacing ? pendingSpace : needsLeadingSpace(last.text, tok) ? " " : "") + tok;
      } else {
        runs.push({ speakerId, text: tok.trimStart() });
      }
      pendingSpace = "";
    }

    for (const r of runs) r.text = r.text.trim();
  }

  const nonEmpty = runs.filter((r) => r.text.length > 0);
  if (nonEmpty.length > 0) return nonEmpty;
  const fallback = fallbackText?.trim();
  return fallback ? [{ speakerId: null, text: fallback }] : [];
}

/** Extracts clean text spoken ONLY by `lockedSpeakerId` from `words[]` tokens. */
export function extractSpeakerText(
  words: ScribeWordToken[],
  lockedSpeakerId: string | null,
): string {
  if (!lockedSpeakerId || !words.length) return "";
  let out = "";
  for (const r of extractSpeakerRuns(words)) {
    if (r.speakerId !== lockedSpeakerId) continue;
    out += (needsLeadingSpace(out, r.text) ? " " : "") + r.text;
  }
  return out.trim();
}

function appendFormattedRuns(
  runs: SpeakerRun[],
  cursor: FormatCursor,
  speakerNames: Record<string, string>,
): string {
  let out = "";
  for (const r of runs) {
    const effId = r.speakerId ?? cursor.speakerId;
    if (!cursor.hasOutput) {
      out += `${formatSpeakerLabel(effId, speakerNames)}: ${r.text}`;
    } else if (effId !== cursor.speakerId) {
      out += `\n${formatSpeakerLabel(effId, speakerNames)}: ${r.text}`;
    } else {
      out += (needsLeadingSpace(cursor.tail, r.text) ? " " : "") + r.text;
    }
    cursor.hasOutput = true;
    cursor.speakerId = effId;
    cursor.tail = r.text;
  }
  return out;
}

/**
 * Tracks realtime diarized transcript history for `everyone_with_names` mode:
 * retroactively applies chained `speakers_merged` and `speaker_names` updates
 * while emitting incremental forward-only deltas for OS text injection.
 */
export class DiarizedTranscriptState {
  private runs: SpeakerRun[] = [];
  private partialRuns: SpeakerRun[] = [];
  private speakerNames: Record<string, string> = {};
  private injectCursor: FormatCursor = { hasOutput: false, speakerId: null, tail: "" };

  private collapseSettled(): SpeakerRun[] {
    const collapsed: SpeakerRun[] = [];
    for (const r of this.runs) {
      const prev = collapsed[collapsed.length - 1];
      const effId = r.speakerId ?? prev?.speakerId ?? null;
      if (prev && prev.speakerId === effId) {
        prev.text += (needsLeadingSpace(prev.text, r.text) ? " " : "") + r.text;
      } else {
        collapsed.push({ speakerId: effId, text: r.text });
      }
    }
    return collapsed;
  }

  private formatTurns(turns: SpeakerRun[]): string {
    return turns
      .map((t) => `${formatSpeakerLabel(t.speakerId, this.speakerNames)}: ${t.text}`)
      .join("\n");
  }

  renderSettled(): string {
    return this.formatTurns(this.collapseSettled());
  }

  renderPreview(): { fullPreview: string; unsettledSuffix: string } {
    const settledTurns = this.collapseSettled();
    const settledText = this.formatTurns(settledTurns);
    if (this.partialRuns.length === 0) {
      return { fullPreview: settledText, unsettledSuffix: "" };
    }
    const last = settledTurns[settledTurns.length - 1];
    const suffix = appendFormattedRuns(
      this.partialRuns,
      { hasOutput: settledTurns.length > 0, speakerId: last?.speakerId ?? null, tail: last?.text ?? "" },
      this.speakerNames,
    );
    return { fullPreview: settledText + suffix, unsettledSuffix: suffix };
  }

  private commitRuns(incoming: SpeakerRun[]): { delta: string; fullText: string } {
    if (incoming.length === 0) return { delta: "", fullText: this.renderSettled() };
    for (const r of incoming) this.runs.push({ ...r });
    const delta = appendFormattedRuns(incoming, this.injectCursor, this.speakerNames);
    return { delta, fullText: this.renderSettled() };
  }

  addCommitted(words: ScribeWordToken[], fallbackText?: string): { delta: string; fullText: string } {
    this.partialRuns = [];
    return this.commitRuns(extractSpeakerRuns(words, fallbackText));
  }

  flushPendingPartial(): { delta: string; fullText: string } {
    const pending = this.partialRuns;
    this.partialRuns = [];
    return this.commitRuns(pending);
  }

  setPartial(
    words: ScribeWordToken[],
    fallbackText?: string,
  ): { fullPreview: string; unsettledSuffix: string } {
    this.partialRuns = extractSpeakerRuns(words, fallbackText);
    return this.renderPreview();
  }

  mergeSpeaker(
    fromId: string,
    toId: string,
  ): { changed: boolean; fullText: string; preview: { fullPreview: string; unsettledSuffix: string } } {
    let changed = false;
    for (const list of [this.runs, this.partialRuns]) {
      for (const r of list) {
        if (r.speakerId === fromId) {
          r.speakerId = toId;
          changed = true;
        }
      }
    }
    if (this.injectCursor.speakerId === fromId) this.injectCursor.speakerId = toId;
    if (this.speakerNames[fromId] && !this.speakerNames[toId]) {
      this.speakerNames[toId] = this.speakerNames[fromId]!;
      delete this.speakerNames[fromId];
      changed = true;
    }
    return { changed, fullText: this.renderSettled(), preview: this.renderPreview() };
  }

  setSpeakerNames(
    rawMap: Record<string, unknown>,
  ): { fullText: string; preview: { fullPreview: string; unsettledSuffix: string } } {
    const next: Record<string, string> = {};
    for (const [id, name] of Object.entries(rawMap)) {
      if (typeof name === "string" && name.trim()) next[id] = name.trim();
    }
    this.speakerNames = next;
    return { fullText: this.renderSettled(), preview: this.renderPreview() };
  }

  hasPartial(): boolean {
    return this.partialRuns.length > 0;
  }
}

/**
 * ElevenLabs Scribe v3 Live WebSocket driver:
 * parallel T=0 ms mic buffering, direct `xi-api-key` upgrade header, 1-chunk
 * lookbehind `commit: true` flush, and 3 speaker modes (`everyone` / `only_me` / `everyone_with_names`).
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

  private buildQueryParams(
    sampleRate: number,
    commitStrategy: string,
    speakerMode: SpeakerMode,
    keepaliveIntervalMs?: number,
  ): URLSearchParams {
    const modelId = this.config.modelId || "scribe_v3_live";
    const params = new URLSearchParams({
      model_id: modelId,
      audio_format: `pcm_${sampleRate}`,
      commit_strategy: commitStrategy,
    });

    const primaryParts = (this.config.language ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const primaryLang = primaryParts[0] ?? "";
    if (primaryLang) {
      params.set("language_code", primaryLang);
      const secondaryList = [
        ...primaryParts.slice(1),
        ...(this.config.secondaryLanguage ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      ];
      for (const sec of new Set(secondaryList)) {
        if (sec !== primaryLang) params.append("secondary_languages", sec);
      }
    }
    if (this.config.multilangMode && modelId === "scribe_v3_live") params.set("multilang_mode", "true");
    if (speakerMode !== "everyone") params.set("diarize", "true");
    if (speakerMode === "everyone_with_names") params.set("infer_speaker_names", "true");
    if (this.config.noVerbatim) params.set("no_verbatim", "true");
    if (keepaliveIntervalMs && keepaliveIntervalMs >= 500 && keepaliveIntervalMs <= 10000) {
      params.set("keepalive_interval_ms", String(Math.round(keepaliveIntervalMs)));
    }
    for (const term of this.config.keyterms) {
      if (term.trim()) params.append("keyterms", term.trim());
    }
    return params;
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
      onTranscriptUpdate,
      onMetrics,
    } = options;

    const trimmedKey = apiKey.trim();
    if (!trimmedKey) throw new Error("ElevenLabs API key is not configured.");

    const speakerMode: SpeakerMode = this.config.speakerMode ?? "everyone";
    const diarizeEnabled = speakerMode !== "everyone";
    const namedMode = speakerMode === "everyone_with_names";
    const onlyMeMode = speakerMode === "only_me";

    const params = this.buildQueryParams(sampleRate, commitStrategy, speakerMode, keepaliveIntervalMs);
    const host = this.config.endpoint.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    let wsHeaders: Record<string, string> | undefined;

    if (this.config.authMode === "token" && !this.wsBaseUrlOverride) {
      onState?.("fetching_token");
      const resp = await fetch(`https://${host}/v1/single-use-token/realtime_scribe`, {
        method: "POST",
        headers: { "xi-api-key": trimmedKey },
        signal,
      });
      if (!resp.ok) throw new Error(`ElevenLabs token HTTP ${resp.status}: ${await resp.text()}`);
      const data = (await resp.json()) as { token?: string };
      if (!data.token) throw new Error("ElevenLabs single-use token response missing token");
      params.set("token", data.token);
    } else {
      wsHeaders = { "xi-api-key": trimmedKey };
    }

    const baseWs = this.wsBaseUrlOverride ?? `wss://${host}/v1/speech-to-text/realtime`;
    onState?.("connecting");
    const ws = this.wsFactory(`${baseWs}?${params.toString()}`, wsHeaders ? { headers: wsHeaders } : undefined);

    let markReady!: () => void;
    const ready = new Promise<void>((r) => (markReady = r));
    let markSettled!: () => void;
    const settledDone = new Promise<void>((r) => (markSettled = r));

    let settled = false;
    let connectMs: number | null = null;
    let commitSentAt: number | null = null;
    let flushToCommitMs: number | null = null;
    let bytesTransmitted = 0;
    let chunksSent = 0;

    const segments: string[] = [];
    const diarizedDone = new Set<number>();
    const diarized = new DiarizedTranscriptState();
    let committedCount = 0;
    let lockedSpeakerId: string | null = null;
    let awaitingDiarizeIndex: number | null = null;
    let partialText = "";
    let commitSent = false;
    let held: Uint8Array | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let finishSession!: (finalText: string) => void;

    const renderJoined = (includePartial: boolean): string =>
      [...segments, includePartial ? partialText : ""]
        .map((s) => s.trim())
        .filter(Boolean)
        .join(" ");

    const currentFinalText = (): string => (namedMode ? diarized.renderSettled() : renderJoined(false));

    const emitSegment = (segText: string, trim = true) => {
      const out = trim ? segText.trim() : segText;
      if (!out.trim()) return;
      segments.push(out);
      onCommittedSegment?.(out);
    };

    const sendChunk = (bytes: Uint8Array, commit: boolean) => {
      ws.send(
        JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: bytes.byteLength ? bytes.toBase64() : "",
          commit,
          sample_rate: sampleRate,
        }),
      );
      chunksSent++;
      bytesTransmitted += bytes.byteLength;
      onMetrics?.({ bytesTransmitted, chunksSent });
    };

    let onAbortRef: (() => void) | null = null;
    const resultPromise = new Promise<TranscribeResult>((resolve, reject) => {
      finishSession = (finalText: string) => {
        if (settled) return;
        settled = true;
        markSettled();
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
        markSettled();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      onAbortRef = () => fail(new Error("Transcription aborted"));
      signal?.addEventListener("abort", onAbortRef, { once: true });

      ws.onmessage = (ev) => {
        try {
          const raw = typeof ev.data === "string" ? ev.data : utf8Decoder.decode(ev.data as ArrayBuffer);
          const msg = JSON.parse(raw) as Record<string, unknown>;
          const msgType = typeof msg.message_type === "string" ? msg.message_type : "";

          switch (msgType) {
            case "session_started":
              connectMs = Math.round(performance.now() - startTs);
              onMetrics?.({ connectMs });
              markReady();
              return;

            case "partial_transcript": {
              const words = Array.isArray(msg.words) ? (msg.words as ScribeWordToken[]) : [];
              const rawText = typeof msg.text === "string" ? msg.text : "";
              if (namedMode) {
                const { fullPreview, unsettledSuffix } = diarized.setPartial(words, rawText);
                partialText = unsettledSuffix;
                onPartial?.(fullPreview, unsettledSuffix);
                return;
              }
              if (onlyMeMode && words.length > 0) {
                const previewSpeaker = lockedSpeakerId ?? findFirstSpeakerId(words);
                partialText = previewSpeaker ? extractSpeakerText(words, previewSpeaker) : "";
              } else {
                partialText = rawText;
              }
              onPartial?.(renderJoined(true), partialText);
              return;
            }

            case "committed_transcript":
            case "committed_transcript_with_timestamps": {
              const segText = typeof msg.text === "string" ? msg.text.trim() : "";
              const idx = typeof msg.segment_index === "number" ? msg.segment_index : committedCount;
              committedCount++;
              partialText = "";

              if (!diarizeEnabled) {
                emitSegment(segText);
                onPartial?.(renderJoined(false), "");
                if (commitSent) finishSession(renderJoined(false));
                return;
              }
              if (!segText) {
                onPartial?.(currentFinalText(), "");
                if (commitSent) finishSession(currentFinalText());
                return;
              }
              if (commitSent) {
                if (diarizedDone.has(idx)) finishSession(currentFinalText());
                else awaitingDiarizeIndex = idx;
              }
              return;
            }

            case "diarized_transcript": {
              if (!diarizeEnabled) return;
              const idx = typeof msg.segment_index === "number" ? msg.segment_index : diarizedDone.size;
              diarizedDone.add(idx);
              const words = Array.isArray(msg.words) ? (msg.words as ScribeWordToken[]) : [];
              const fallbackText = typeof msg.text === "string" ? msg.text : "";
              partialText = "";

              if (namedMode) {
                const { delta, fullText } = diarized.addCommitted(words, fallbackText);
                emitSegment(delta, false);
                onTranscriptUpdate?.(fullText);
                onPartial?.(fullText, "");
              } else {
                if (!lockedSpeakerId) lockedSpeakerId = findFirstSpeakerId(words);
                emitSegment(lockedSpeakerId ? extractSpeakerText(words, lockedSpeakerId) : "");
                onPartial?.(renderJoined(false), "");
              }
              if (commitSent && awaitingDiarizeIndex !== null && idx >= awaitingDiarizeIndex) {
                finishSession(currentFinalText());
              }
              return;
            }

            case "speakers_merged": {
              const fromId = typeof msg.from_speaker_id === "string" ? msg.from_speaker_id : "";
              const toId = typeof msg.to_speaker_id === "string" ? msg.to_speaker_id : "";
              if (!fromId || !toId) return;
              if (onlyMeMode && lockedSpeakerId === fromId) {
                lockedSpeakerId = toId;
              } else if (namedMode) {
                const res = diarized.mergeSpeaker(fromId, toId);
                if (res.changed) {
                  onTranscriptUpdate?.(res.fullText);
                  partialText = res.preview.unsettledSuffix;
                  onPartial?.(res.preview.fullPreview, res.preview.unsettledSuffix);
                }
              }
              return;
            }

            case "speaker_names":
              if (namedMode && msg.speaker_names && typeof msg.speaker_names === "object") {
                const res = diarized.setSpeakerNames(msg.speaker_names as Record<string, unknown>);
                onTranscriptUpdate?.(res.fullText);
                partialText = res.preview.unsettledSuffix;
                onPartial?.(res.preview.fullPreview, res.preview.unsettledSuffix);
              }
              return;

            case "eager_end_of_turn":
            case "turn_resumed":
            case "keyterms_updated":
            case "keyterms_update_rejected":
            case "warning":
              return;

            default:
              if (msg.error || msgType === "error" || msgType.endsWith("_error")) {
                fail(`${msgType || "error"}: ${String(msg.error ?? JSON.stringify(msg))}`);
              }
          }
        } catch (err) {
          fail(err);
        }
      };

      ws.onerror = () => fail("ElevenLabs WebSocket error");
      ws.onclose = (ev) => {
        if (settled) return;
        if (commitSent && (segments.length > 0 || diarizeEnabled)) {
          finishSession(currentFinalText());
        } else {
          fail(`WebSocket closed before commit (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})`);
        }
      };
    });

    resultPromise.catch(() => {});

    const reader = audioStream.getReader();
    try {
      await Promise.race([ready, settledDone]);
      if (settled) return await resultPromise;

      onState?.("streaming");
      let totalInputBytes = 0;

      while (!settled && ws.readyState === WS_OPEN) {
        const readPromise = reader.read();
        readPromise.catch(() => {});
        const next = await Promise.race([readPromise, settledDone.then(() => null)]);
        if (!next || next.done || settled || ws.readyState !== WS_OPEN) break;

        if (!next.value?.byteLength) continue;
        totalInputBytes += next.value.byteLength;
        if (held) sendChunk(held, false);
        held = next.value;
      }

      if (settled || ws.readyState !== WS_OPEN) return await resultPromise;
      if (totalInputBytes === 0) {
        return { text: "", segments: [], connectMs, flushToCommitMs: 0, bytesTransmitted: 0, chunksSent: 0 };
      }

      commitSent = true;
      commitSentAt = performance.now();
      onState?.("committing");
      sendChunk(held ?? new Uint8Array(0), true);
      held = null;

      const settleMs =
        commitStrategy === "manual"
          ? 6000
          : partialText.trim() || awaitingDiarizeIndex !== null
            ? 2500
            : 450;
      settleTimer = setTimeout(() => {
        if (namedMode && diarized.hasPartial()) {
          const { delta, fullText } = diarized.flushPendingPartial();
          partialText = "";
          emitSegment(delta, false);
          onTranscriptUpdate?.(fullText);
          onPartial?.(fullText, "");
        } else if (!namedMode && partialText.trim()) {
          const leftover = partialText.trim();
          partialText = "";
          emitSegment(leftover);
          onPartial?.(renderJoined(false), "");
        }
        finishSession(currentFinalText());
      }, settleMs);

      return await resultPromise;
    } finally {
      if (settleTimer) clearTimeout(settleTimer);
      if (onAbortRef) signal?.removeEventListener("abort", onAbortRef);
      try { reader.releaseLock(); } catch {}
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) ws.close(1000, "done");
    }
  }
}
