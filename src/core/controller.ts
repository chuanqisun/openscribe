import type { AudioBackend, AudioCaptureSession } from "../audio/backend.ts";
import { isCommitStrategy, isSpeakerMode, mergeConfig, saveConfig } from "./config.ts";
import { needsLeadingSpace } from "./format.ts";
import type { SecretStore } from "./secrets.ts";
import { DictationStateMachine } from "./state-machine.ts";
import type {
  AudioDevice,
  CommitStrategy,
  CommittedSegmentEvent,
  DictationMetrics,
  HotkeyInputEvent,
  LogEntry,
  OpenScribeConfig,
  SecretStatus,
  SpeakerMode,
  StateMachineEffect,
  StateSnapshot,
  TriggerMode,
} from "./types.ts";
import type { InputBackend, TextInjector } from "../input/backend.ts";
import { createPushStream, type PushStreamHandle, type SttProvider } from "../stt/provider.ts";

interface ActiveSession {
  id: number;
  mode: TriggerMode;
  startedAt: number;
  commitRequestedAt: number | null;
  capture: AudioCaptureSession;
  pushStream: PushStreamHandle;
  abortController: AbortController;
  sttPromise: Promise<void>;
  committing: boolean;
  typingQueue: Promise<void>;
  flushedSegments: number;
}

export interface ControllerDeps {
  config: OpenScribeConfig;
  audioBackend: AudioBackend | null;
  sttProvider: SttProvider;
  secretStore: SecretStore;
  inputBackend: InputBackend;
  textInjector?: TextInjector;
  onConfigUpdated?: (config: OpenScribeConfig) => void;
}

const FATAL_STT_ERR =
  /(auth_error|quota_exceeded|unaccepted_terms|invalid_request|not set|not configured|HTTP 401|HTTP 403)/i;

function emptyMetrics(): DictationMetrics {
  return {
    connectMs: null,
    flushToCommitMs: null,
    endToFinalMs: null,
    durationMs: 0,
    bytesCaptured: 0,
    bytesTransmitted: 0,
    chunksSent: 0,
  };
}

export class OpenScribeController {
  private config: OpenScribeConfig;
  private readonly sm: DictationStateMachine;
  private readonly audioBackend: AudioBackend | null;
  private readonly sttProvider: SttProvider;
  private readonly secretStore: SecretStore;
  private readonly inputBackend: InputBackend;
  private readonly textInjector: TextInjector;
  private readonly onConfigUpdated?: (config: OpenScribeConfig) => void;

  private activeSession: ActiveSession | null = null;
  private nextSessionId = 1;
  private doubleTapTimer: ReturnType<typeof setTimeout> | null = null;

  private rmsLevel = 0;
  private interimText = "";
  private committedSeq = 0;
  private lastCommitted: CommittedSegmentEvent | null = null;
  private lastTranscript = "";
  private lastError: string | null = null;
  private uiWindowFocused = false;
  private secretStatus: SecretStatus = {
    configured: false,
    source: "none",
    masked: null,
    keyringAvailable: true,
  };
  private metrics: DictationMetrics = emptyMetrics();

  private readonly logs: LogEntry[] = [];
  private readonly listeners = new Set<(snapshot: StateSnapshot) => void>();
  private readonly rmsListeners = new Set<(level: number) => void>();
  private readonly logListeners = new Set<(entry: LogEntry) => void>();

  constructor(deps: ControllerDeps) {
    this.config = deps.config;
    this.audioBackend = deps.audioBackend;
    this.sttProvider = deps.sttProvider;
    this.secretStore = deps.secretStore;
    this.inputBackend = deps.inputBackend;
    this.textInjector = deps.textInjector ?? {
      name: "uinput",
      injectText: (text, delayMs) => deps.inputBackend.typeText(text, delayMs),
    };
    this.onConfigUpdated = deps.onConfigUpdated;
    this.sm = new DictationStateMachine(this.config.hotkey);
  }

  async init(): Promise<void> {
    this.secretStatus = await this.secretStore.getStatus();
    this.inputBackend.start((ev) => this.dispatch(ev));
    this.textInjector.start?.();
    this.log(
      "info",
      `Initialized (audio=${this.audioBackend?.name ?? "none"}, text=${this.textInjector.name}, key=${this.secretStatus.source})`,
    );
    this.emitSnapshot();
  }

  shutdown(): void {
    this.clearDoubleTapTimer();
    if (this.activeSession) this.abortActiveSession("shutdown");
    this.textInjector.stop?.();
    this.inputBackend.stop();
  }

  getConfig(): OpenScribeConfig {
    return structuredClone(this.config);
  }

  async updateConfig(patch: Partial<OpenScribeConfig>): Promise<OpenScribeConfig> {
    this.config = mergeConfig(this.config, patch);
    this.sm.updateConfig(this.config.hotkey);
    this.inputBackend.updateBinding(this.config.hotkey);
    this.onConfigUpdated?.(this.config);
    await saveConfig(this.config);
    this.log("info", "Configuration saved.");
    this.emitSnapshot();
    return this.getConfig();
  }

  async updateDictationOptions(patch: {
    speakerMode?: SpeakerMode;
    language?: string;
    secondaryLanguage?: string;
    multilangMode?: boolean;
    commitStrategy?: CommitStrategy;
    noVerbatim?: boolean;
  }): Promise<OpenScribeConfig> {
    const next = { ...this.config.elevenlabs };
    if (isSpeakerMode(patch.speakerMode)) next.speakerMode = patch.speakerMode;
    if (typeof patch.language === "string") next.language = patch.language.trim();
    if (typeof patch.secondaryLanguage === "string") next.secondaryLanguage = patch.secondaryLanguage.trim();
    if (typeof patch.multilangMode === "boolean") next.multilangMode = patch.multilangMode;
    if (isCommitStrategy(patch.commitStrategy)) {
      next.pttCommitStrategy = patch.commitStrategy;
      next.handsFreeCommitStrategy = patch.commitStrategy;
    }
    if (typeof patch.noVerbatim === "boolean") next.noVerbatim = patch.noVerbatim;
    return this.updateConfig({ elevenlabs: next });
  }

  async setSpeakerMode(mode: SpeakerMode): Promise<OpenScribeConfig> {
    if (!isSpeakerMode(mode) || mode === this.config.elevenlabs.speakerMode) {
      return this.getConfig();
    }
    return this.updateDictationOptions({ speakerMode: mode });
  }

  async listDevices(): Promise<AudioDevice[]> {
    return this.audioBackend ? this.audioBackend.listDevices() : [];
  }

  async getSecretStatus(): Promise<SecretStatus> {
    this.secretStatus = await this.secretStore.getStatus();
    return this.secretStatus;
  }

  async setApiKey(key: string): Promise<SecretStatus> {
    this.secretStatus = await this.secretStore.setApiKey(key);
    this.log("info", `ElevenLabs API key saved via ${this.secretStatus.source}.`);
    this.emitSnapshot();
    return this.secretStatus;
  }

  async clearApiKey(): Promise<SecretStatus> {
    this.secretStatus = await this.secretStore.clearApiKey();
    this.log("info", "Cleared stored ElevenLabs API key.");
    this.emitSnapshot();
    return this.secretStatus;
  }

  getLogs(): LogEntry[] {
    return [...this.logs];
  }

  getSnapshot(): StateSnapshot {
    return {
      state: this.sm.getState(),
      mode: this.sm.getMode(),
      paused: this.sm.isPaused(),
      rmsLevel: this.rmsLevel,
      interimText: this.interimText,
      lastCommitted: this.lastCommitted,
      lastTranscript: this.lastTranscript,
      lastError: this.lastError,
      audioBackend: this.audioBackend?.name ?? "none",
      inputd: this.inputBackend.getStatus(),
      secretStatus: this.secretStatus,
      metrics: { ...this.metrics },
      activeDeviceId: this.config.audio.deviceId,
      speakerMode: this.config.elevenlabs.speakerMode,
      language: this.config.elevenlabs.language,
      secondaryLanguage: this.config.elevenlabs.secondaryLanguage,
      multilangMode: this.config.elevenlabs.multilangMode,
      commitStrategy: this.config.elevenlabs.handsFreeCommitStrategy || "turn_prediction",
      noVerbatim: this.config.elevenlabs.noVerbatim,
    };
  }

  /** Subscribes to semantic state/transcript changes (never spammed by raw audio chunks). */
  subscribe(fn: (snapshot: StateSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Subscribes to lightweight high-frequency microphone RMS level updates (0..1). */
  subscribeRms(fn: (level: number) => void): () => void {
    this.rmsListeners.add(fn);
    return () => this.rmsListeners.delete(fn);
  }

  subscribeLogs(fn: (entry: LogEntry) => void): () => void {
    this.logListeners.add(fn);
    return () => this.logListeners.delete(fn);
  }

  setUiWindowFocused(focused: boolean): void {
    this.uiWindowFocused = focused;
  }

  clearTranscript(): void {
    this.lastTranscript = "";
    this.interimText = "";
    this.lastError = null;
    this.metrics.endToFinalMs = null;
    this.emitSnapshot();
  }

  rescanInput(): void {
    this.inputBackend.rescan();
  }

  logMessage(level: LogEntry["level"], message: string): void {
    this.log(level, message);
  }

  notifyInputdConnectionChange(): void {
    const st = this.inputBackend.getStatus();
    if (st.connected) {
      const grabbed = st.grabbedNames.length ? st.grabbedNames.join(", ") : "none";
      const denied = st.deniedNames.length
        ? ` | permission needed: ${st.deniedNames.join(", ")} (run ./scripts/install-input-access.sh)`
        : "";
      this.log(st.deniedNames.length ? "warn" : "info", `inputd connected — grabbed: ${grabbed}${denied}`);
    }
    this.emitSnapshot();
  }

  dispatch(event: HotkeyInputEvent): void {
    const effects = this.sm.handleEvent(event);
    this.applyEffects(effects);
    this.emitSnapshot();
  }

  private applyEffects(effects: StateMachineEffect[]): void {
    for (const eff of effects) {
      switch (eff.type) {
        case "start_session":
          void this.startSession(eff.mode);
          break;
        case "upgrade_to_handsfree":
          if (this.activeSession) {
            this.activeSession.mode = "handsfree";
            this.log("info", "Upgraded live session to Hands-Free mode (press Escape to stop).");
          }
          break;
        case "commit_session":
          void this.commitActiveSession();
          break;
        case "cancel_session":
          this.abortActiveSession(eff.reason);
          break;
        case "set_grab_escape":
          this.inputBackend.setGrabEscape(eff.enabled);
          break;
        case "schedule_double_tap_timeout":
          this.clearDoubleTapTimer();
          this.doubleTapTimer = setTimeout(() => {
            this.doubleTapTimer = null;
            this.applyEffects(this.sm.onDoubleTapTimeout());
            this.emitSnapshot();
          }, eff.delayMs);
          break;
        case "clear_double_tap_timeout":
          this.clearDoubleTapTimer();
          break;
      }
    }
  }

  private clearDoubleTapTimer(): void {
    if (this.doubleTapTimer) {
      clearTimeout(this.doubleTapTimer);
      this.doubleTapTimer = null;
    }
  }

  /**
   * Starts audio capture synchronously at T=0 ms and buffers PCM chunks into
   * the PushStream while resolving the API key and establishing the ElevenLabs WS.
   */
  private async startSession(mode: TriggerMode): Promise<void> {
    if (!this.audioBackend) {
      this.lastError = "No Linux audio backend available (PipeWire/PulseAudio/ALSA).";
      this.log("error", this.lastError);
      this.applyEffects(this.sm.onSessionFinished());
      this.emitSnapshot();
      return;
    }

    const sessionId = this.nextSessionId++;
    this.lastError = null;
    this.interimText = "";
    this.setRms(0);
    this.metrics = emptyMetrics();

    const maxBytes = Math.round(
      (this.config.audio.sampleRate * 2 * this.config.audio.maxPreBufferMs) / 1000,
    );
    const pushStream = createPushStream(maxBytes);
    const abortController = new AbortController();

    const capture = this.audioBackend.startCapture({
      deviceId: this.config.audio.deviceId,
      sampleRate: this.config.audio.sampleRate,
      chunkMs: this.config.audio.chunkMs,
      onChunk: (pcm, rms) => {
        if (this.activeSession?.id !== sessionId) return;
        this.metrics.bytesCaptured += pcm.byteLength;
        this.metrics.durationMs = Math.round(performance.now() - this.activeSession.startedAt);
        pushStream.push(pcm);
        this.setRms(rms);
      },
      onError: (err) => {
        if (this.activeSession?.id !== sessionId) return;
        this.lastError = err.message;
        this.log("error", `Audio capture error: ${err.message}`);
        this.abortActiveSession("audio_error");
      },
    });

    const session: ActiveSession = {
      id: sessionId,
      mode,
      startedAt: performance.now(),
      commitRequestedAt: null,
      capture,
      pushStream,
      abortController,
      sttPromise: Promise.resolve(),
      committing: false,
      typingQueue: Promise.resolve(),
      flushedSegments: 0,
    };
    this.activeSession = session;
    void this.textInjector.onSessionStart?.();
    this.log("info", `Started ${mode} capture (device=${this.config.audio.deviceId}); buffering audio...`);

    const namedDiarize = this.config.elevenlabs.speakerMode === "everyone_with_names";
    let priorTranscriptText = namedDiarize ? this.lastTranscript : "";
    let didReconnectInSession = false;
    let streamFlushedSegments = 0;

    const enqueueFlush = (segment: string) => {
      if (namedDiarize) {
        if (!segment.trim()) return;
        const out =
          didReconnectInSession && streamFlushedSegments === 0 && !segment.startsWith("\n")
            ? `\n${segment}`
            : segment;
        session.flushedSegments++;
        streamFlushedSegments++;
        this.interimText = "";
        this.lastCommitted = { seq: ++this.committedSeq, text: segment.trim() };
        session.typingQueue = session.typingQueue.then(() => this.injectText(out));
        this.emitSnapshot();
        return;
      }

      const cleaned = segment.trim();
      if (!cleaned) return;
      const out =
        session.flushedSegments > 0 && needsLeadingSpace(this.lastTranscript, cleaned)
          ? ` ${cleaned}`
          : cleaned;
      session.flushedSegments++;
      streamFlushedSegments++;
      this.interimText = "";
      this.lastCommitted = { seq: ++this.committedSeq, text: cleaned };
      this.lastTranscript =
        session.flushedSegments === 1 ? cleaned : `${this.lastTranscript}${out}`;
      session.typingQueue = session.typingQueue.then(() => this.injectText(out));
      this.emitSnapshot();
    };

    session.sttPromise = (async () => {
      try {
        const { key } = await this.secretStore.getApiKey();
        if (abortController.signal.aborted) return;
        if (!key) {
          throw new Error("ElevenLabs API key not set. Open the Mini UI or set ELEVENLABS_API_KEY.");
        }

        let reconnectAttempts = 0;
        let lastResult: Awaited<ReturnType<SttProvider["transcribeStream"]>> | null = null;

        while (!abortController.signal.aborted) {
          const activeStrategy =
            session.mode === "handsfree"
              ? this.config.elevenlabs.handsFreeCommitStrategy
              : this.config.elevenlabs.pttCommitStrategy;
          streamFlushedSegments = 0;

          try {
            lastResult = await this.sttProvider.transcribeStream({
              apiKey: key,
              audioStream: pushStream.stream,
              sampleRate: this.config.audio.sampleRate,
              commitStrategy: activeStrategy,
              keepaliveIntervalMs: session.mode === "handsfree" ? 5000 : undefined,
              signal: abortController.signal,
              onPartial: (_joined, unsettledOnly) => {
                if (this.activeSession?.id !== sessionId) return;
                const current = namedDiarize
                  ? (unsettledOnly ?? "").trimEnd()
                  : (unsettledOnly ?? "").trim();
                if (current === this.interimText) return;
                this.interimText = current;
                this.emitSnapshot();
              },
              onCommittedSegment: (segment) => {
                if (this.activeSession?.id !== sessionId || abortController.signal.aborted) return;
                reconnectAttempts = 0;
                enqueueFlush(segment);
              },
              onTranscriptUpdate: (fullText) => {
                if (!namedDiarize || this.activeSession?.id !== sessionId || abortController.signal.aborted) return;
                const combined = priorTranscriptText
                  ? (fullText ? `${priorTranscriptText}\n${fullText}` : priorTranscriptText)
                  : fullText;
                if (combined === this.lastTranscript) return;
                this.lastTranscript = combined;
                this.emitSnapshot();
              },
              onMetrics: (m) => {
                if (this.activeSession?.id !== sessionId) return;
                Object.assign(this.metrics, m);
              },
            });

            if (session.mode === "handsfree" && !session.committing && !abortController.signal.aborted) {
              reconnectAttempts = 0;
              if (namedDiarize && this.lastTranscript) {
                priorTranscriptText = this.lastTranscript;
                didReconnectInSession = true;
              }
              this.log("info", "Hands-Free stream refreshed; continuing to listen until Escape.");
              continue;
            }
            break;
          } catch (err) {
            if (abortController.signal.aborted) return;
            const errMsg = err instanceof Error ? err.message : String(err);
            if (
              session.mode === "handsfree" &&
              !session.committing &&
              !FATAL_STT_ERR.test(errMsg) &&
              reconnectAttempts < 5
            ) {
              reconnectAttempts++;
              if (namedDiarize && this.lastTranscript) {
                priorTranscriptText = this.lastTranscript;
                didReconnectInSession = true;
              }
              this.log("warn", `Hands-Free stream interrupted (${errMsg}); reconnecting (${reconnectAttempts}/5)...`);
              await Bun.sleep(250 * reconnectAttempts);
              continue;
            }
            throw err;
          }
        }

        if (abortController.signal.aborted || !lastResult) return;

        const endToFinalMs =
          session.commitRequestedAt !== null
            ? Math.max(0, Math.round(performance.now() - session.commitRequestedAt))
            : lastResult.flushToCommitMs;

        Object.assign(this.metrics, {
          connectMs: lastResult.connectMs,
          flushToCommitMs: lastResult.flushToCommitMs,
          endToFinalMs,
          bytesTransmitted: lastResult.bytesTransmitted,
          chunksSent: lastResult.chunksSent,
        });

        const finalText = lastResult.text.trim();
        if (finalText && session.flushedSegments === 0) {
          enqueueFlush(finalText);
          if (namedDiarize) {
            this.lastTranscript = priorTranscriptText
              ? `${priorTranscriptText}\n${finalText}`
              : finalText;
            this.emitSnapshot();
          }
        }

        if (session.flushedSegments > 0 && this.config.input.appendTrailingSpace) {
          session.typingQueue = session.typingQueue.then(() => this.injectText(" "));
        }
        await session.typingQueue;

        this.log(
          "info",
          this.lastTranscript
            ? `Committed (${this.lastTranscript.length} chars, latency=${endToFinalMs ?? "?"}ms, connect=${lastResult.connectMs ?? "?"}ms)`
            : "Session completed with empty transcript.",
        );
      } catch (err) {
        if (!abortController.signal.aborted) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.log("error", `STT error: ${this.lastError}`);
        }
      } finally {
        if (this.activeSession?.id === sessionId) {
          this.activeSession = null;
          this.interimText = "";
          this.setRms(0);
          void this.textInjector.onSessionEnd?.();
          this.applyEffects(this.sm.onSessionFinished());
          this.emitSnapshot();
        }
      }
    })();
  }

  private async commitActiveSession(): Promise<void> {
    const session = this.activeSession;
    if (!session || session.committing) return;
    session.committing = true;
    session.commitRequestedAt = performance.now();

    const tailMs = Math.max(0, Math.min(250, this.config.audio.trailingTailMs));
    if (tailMs > 0) await Bun.sleep(tailMs);

    if (this.activeSession?.id !== session.id) return;
    await session.capture.stop();
    session.pushStream.close();
    this.setRms(0);
    this.emitSnapshot();
  }

  private abortActiveSession(reason: string): void {
    const session = this.activeSession;
    if (!session) return;
    this.activeSession = null;
    session.abortController.abort(new Error(reason));
    session.capture.abort();
    session.pushStream.abort(new Error(reason));
    void this.textInjector.onSessionEnd?.();
    this.interimText = "";
    this.setRms(0);
    this.log("info", `Session aborted (${reason}).`);
    this.emitSnapshot();
  }

  private async injectText(text: string): Promise<void> {
    if (this.uiWindowFocused) return;
    const res = await this.textInjector.injectText(text, this.config.input.typeDelayMs);
    if (!res.injected) {
      this.log("warn", `Transcript ready but not injected (${res.method}): "${text.slice(0, 60)}"`);
    }
  }

  private setRms(level: number): void {
    this.rmsLevel = level;
    for (const fn of this.rmsListeners) fn(level);
  }

  private log(level: LogEntry["level"], message: string): void {
    const entry: LogEntry = { ts: Date.now(), level, message };
    this.logs.push(entry);
    if (this.logs.length > 100) this.logs.shift();
    for (const fn of this.logListeners) fn(entry);
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }
}
