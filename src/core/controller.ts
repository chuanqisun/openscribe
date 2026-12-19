import type { AudioBackend, AudioCaptureSession } from "../audio/backend.ts";
import { mergeConfig, saveConfig } from "./config.ts";
import type { SecretStore } from "./secrets.ts";
import { DictationStateMachine } from "./state-machine.ts";
import type {
  AudioDevice,
  CommittedSegmentEvent,
  DictationMetrics,
  HotkeyInputEvent,
  LogEntry,
  OpenScribeConfig,
  SecretStatus,
  StateMachineEffect,
  StateSnapshot,
  TriggerMode,
} from "./types.ts";
import type { InputBackend } from "../input/backend.ts";
import { createPushStream, type PushStreamHandle, type SttProvider } from "../stt/provider.ts";

interface ActiveSession {
  id: number;
  mode: TriggerMode;
  startedAt: number;
  capture: AudioCaptureSession;
  pushStream: PushStreamHandle;
  abortController: AbortController;
  sttPromise: Promise<void>;
  committing: boolean;
  /** Serialized queue guaranteeing flushed segments type in exact order. */
  typingQueue: Promise<void>;
  /** Number of committed segments already flushed live into the active input box. */
  flushedSegments: number;
}

export interface ControllerDeps {
  config: OpenScribeConfig;
  audioBackend: AudioBackend | null;
  sttProvider: SttProvider;
  secretStore: SecretStore;
  inputBackend: InputBackend;
  onConfigUpdated?: (config: OpenScribeConfig) => void;
}

export class OpenScribeController {
  private config: OpenScribeConfig;
  private readonly sm: DictationStateMachine;
  private audioBackend: AudioBackend | null;
  private readonly sttProvider: SttProvider;
  private readonly secretStore: SecretStore;
  private readonly inputBackend: InputBackend;
  private readonly onConfigUpdated?: (config: OpenScribeConfig) => void;

  private activeSession: ActiveSession | null = null;
  private nextSessionId = 1;
  private doubleTapTimer: ReturnType<typeof setTimeout> | null = null;

  private rmsLevel = 0;
  private interimText = "";
  private unsettledText = "";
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
  private metrics: DictationMetrics = {
    connectMs: null,
    flushToCommitMs: null,
    durationMs: 0,
    bytesCaptured: 0,
    bytesTransmitted: 0,
    chunksSent: 0,
  };

  private readonly logs: LogEntry[] = [];
  private readonly listeners = new Set<(snapshot: StateSnapshot) => void>();
  private readonly logListeners = new Set<(entry: LogEntry) => void>();

  constructor(deps: ControllerDeps) {
    this.config = deps.config;
    this.audioBackend = deps.audioBackend;
    this.sttProvider = deps.sttProvider;
    this.secretStore = deps.secretStore;
    this.inputBackend = deps.inputBackend;
    this.onConfigUpdated = deps.onConfigUpdated;
    this.sm = new DictationStateMachine(this.config.hotkey);
  }

  async init(): Promise<void> {
    this.secretStatus = await this.secretStore.getStatus();
    this.inputBackend.start((ev) => this.dispatch(ev));
    this.log(
      "info",
      `Initialized (audio=${this.audioBackend?.name ?? "none"}, key=${this.secretStatus.source})`,
    );
    this.emitSnapshot();
  }

  shutdown(): void {
    this.clearDoubleTapTimer();
    if (this.activeSession) {
      this.abortActiveSession("shutdown");
    }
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

  async listDevices(): Promise<AudioDevice[]> {
    if (!this.audioBackend) return [];
    return this.audioBackend.listDevices();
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
      unsettledText: this.unsettledText,
      lastCommitted: this.lastCommitted,
      lastTranscript: this.lastTranscript,
      lastError: this.lastError,
      audioBackend: this.audioBackend?.name ?? "none",
      inputdConnected: this.inputBackend.isConnected(),
      inputd: this.inputBackend.getStatus(),
      secretStatus: this.secretStatus,
      metrics: { ...this.metrics },
      activeDeviceId: this.config.audio.deviceId,
    };
  }

  subscribe(fn: (snapshot: StateSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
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
    this.unsettledText = "";
    this.lastError = null;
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
            const timeoutEffects = this.sm.onDoubleTapTimeout();
            this.applyEffects(timeoutEffects);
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
   * Starts audio capture AT T=0 ms (synchronously!) and buffers PCM chunks into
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
    this.unsettledText = "";
    this.rmsLevel = 0;
    this.metrics = {
      connectMs: null,
      flushToCommitMs: null,
      durationMs: 0,
      bytesCaptured: 0,
      bytesTransmitted: 0,
      chunksSent: 0,
    };

    const maxBytes = Math.round(
      (this.config.audio.sampleRate * 2 * this.config.audio.maxPreBufferMs) / 1000,
    );
    const pushStream = createPushStream(maxBytes);
    const abortController = new AbortController();

    // T=0 ms: Start microphone capture immediately before async API key / WS handshake!
    const capture = this.audioBackend.startCapture({
      deviceId: this.config.audio.deviceId,
      sampleRate: this.config.audio.sampleRate,
      chunkMs: this.config.audio.chunkMs,
      onChunk: (pcm, rms) => {
        if (this.activeSession?.id !== sessionId) return;
        this.rmsLevel = rms;
        this.metrics.bytesCaptured += pcm.byteLength;
        this.metrics.durationMs = Math.round(performance.now() - this.activeSession.startedAt);
        pushStream.push(pcm);
        this.emitSnapshot();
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
      capture,
      pushStream,
      abortController,
      sttPromise: Promise.resolve(),
      committing: false,
      typingQueue: Promise.resolve(),
      flushedSegments: 0,
    };
    this.activeSession = session;
    this.log("info", `Started ${mode} capture (device=${this.config.audio.deviceId}); buffering audio...`);

    const enqueueFlush = (segment: string) => {
      const cleaned = segment.trim();
      if (!cleaned) return;
      const needsLeadingSpace =
        session.flushedSegments > 0 && !/^[,.;:!?)\]}]/.test(cleaned);
      const out = needsLeadingSpace ? ` ${cleaned}` : cleaned;
      session.flushedSegments++;
      this.interimText = "";
      this.unsettledText = "";
      this.lastCommitted = { seq: ++this.committedSeq, text: cleaned };
      this.lastTranscript =
        session.flushedSegments === 1 ? cleaned : `${this.lastTranscript}${out}`;
      session.typingQueue = session.typingQueue.then(() => this.injectText(out));
      this.emitSnapshot();
    };

    const isFatalSttError = (msg: string): boolean =>
      /(auth_error|quota_exceeded|unaccepted_terms|invalid_request|not set|not configured|HTTP 401|HTTP 403)/i.test(
        msg,
      );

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
                const current = (unsettledOnly ?? "").trim();
                this.unsettledText = current;
                this.interimText = current;
                this.emitSnapshot();
              },
              onCommittedSegment: (segment) => {
                if (this.activeSession?.id !== sessionId || abortController.signal.aborted) return;
                reconnectAttempts = 0;
                // Flush every finished segment straight into the focused input box & UI in real time!
                enqueueFlush(segment);
              },
              onMetrics: (m) => {
                if (this.activeSession?.id !== sessionId) return;
                Object.assign(this.metrics, m);
                this.emitSnapshot();
              },
            });

            // In Hands-Free mode, NEVER stop listening unless the user explicitly stopped (committing) or aborted!
            if (
              session.mode === "handsfree" &&
              !session.committing &&
              !abortController.signal.aborted
            ) {
              reconnectAttempts = 0;
              this.log("info", "Hands-Free stream refreshed; continuing to listen until Escape.");
              continue;
            }
            break;
          } catch (err) {
            if (abortController.signal.aborted) return;
            const errMsg = err instanceof Error ? err.message : String(err);
            // In Hands-Free mode, transparently recover from silence/time-limit/transient WS closes!
            if (
              session.mode === "handsfree" &&
              !session.committing &&
              !isFatalSttError(errMsg) &&
              reconnectAttempts < 5
            ) {
              reconnectAttempts++;
              this.log("warn", `Hands-Free stream interrupted (${errMsg}); reconnecting (${reconnectAttempts}/5)...`);
              await Bun.sleep(250 * reconnectAttempts);
              continue;
            }
            throw err;
          }
        }

        if (abortController.signal.aborted || !lastResult) return;

        const finalText = lastResult.text.trim();
        this.metrics.connectMs = lastResult.connectMs;
        this.metrics.flushToCommitMs = lastResult.flushToCommitMs;
        this.metrics.bytesTransmitted = lastResult.bytesTransmitted;
        this.metrics.chunksSent = lastResult.chunksSent;

        // If a fallback settle timer finalized uncommitted text that wasn't already emitted via onCommittedSegment:
        if (finalText && session.flushedSegments === 0) {
          enqueueFlush(finalText);
        }

        if (session.flushedSegments > 0 && this.config.input.appendTrailingSpace) {
          session.typingQueue = session.typingQueue.then(() => this.injectText(" "));
        }
        await session.typingQueue;

        if (this.lastTranscript) {
          this.log(
            "info",
            `Committed (${this.lastTranscript.length} chars, connect=${lastResult.connectMs ?? "?"}ms, commit=${lastResult.flushToCommitMs ?? "?"}ms)`,
          );
        } else {
          this.log("info", "Session completed with empty transcript.");
        }
      } catch (err) {
        if (!abortController.signal.aborted) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.log("error", `STT error: ${this.lastError}`);
        }
      } finally {
        if (this.activeSession?.id === sessionId) {
          this.activeSession = null;
          this.rmsLevel = 0;
          this.interimText = "";
          this.unsettledText = "";
          const finishEffects = this.sm.onSessionFinished();
          this.applyEffects(finishEffects);
          this.emitSnapshot();
        }
      }
    })();
  }

  private async commitActiveSession(): Promise<void> {
    const session = this.activeSession;
    if (!session || session.committing) return;
    session.committing = true;

    // Brief trailing tail ensures the final consonant isn't clipped on key release.
    const tailMs = Math.max(0, Math.min(250, this.config.audio.trailingTailMs));
    if (tailMs > 0) {
      await Bun.sleep(tailMs);
    }

    if (this.activeSession?.id !== session.id) return;
    await session.capture.stop();
    session.pushStream.close();
    this.rmsLevel = 0;
    this.emitSnapshot();
  }

  private abortActiveSession(reason: string): void {
    const session = this.activeSession;
    if (!session) return;
    this.activeSession = null;
    session.abortController.abort(new Error(reason));
    session.capture.abort();
    session.pushStream.abort(new Error(reason));
    this.rmsLevel = 0;
    this.interimText = "";
    this.unsettledText = "";
    this.log("info", `Session aborted (${reason}).`);
    this.emitSnapshot();
  }

  private async injectText(text: string): Promise<void> {
    if (this.uiWindowFocused) {
      // OpenScribe's own Mini UI window has focus: its TranscriptBuffer already receives
      // committed segments via WebSocket, and skipping uinput prevents injected Space/Enter
      // keys from accidentally clicking OpenScribe's focused Hands-Free/Stop/Pause buttons!
      return;
    }
    const res = await this.inputBackend.typeText(text, this.config.input.typeDelayMs);
    if (!res.injected) {
      this.log("warn", `Transcript ready but not injected (${res.method}): "${text.slice(0, 60)}"`);
    }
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
