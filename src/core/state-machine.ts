import type {
  DictationState,
  HotkeyConfig,
  HotkeyInputEvent,
  StateMachineEffect,
  TriggerMode,
} from "./types.ts";

/**
 * Pure, deterministic state machine for OpenScribe dictation gestures:
 *
 * - Push-to-Talk (Super+V hold):
 *     trigger_down -> immediately starts audio capture & WS connect (T=0 ms).
 *     If held >= holdThresholdMs, trigger_up commits immediately with 0 ms delay.
 *
 * - Hands-Free Toggle (Super+Double-V -> Escape to stop):
 *     If first trigger_down..trigger_up is short (< holdThresholdMs), transitions to
 *     `double_tap_wait` for `doubleTapWindowMs` while keeping audio capture hot.
 *     A 2nd trigger_down within the window (whether Super stayed held OR Super+V was
 *     re-pressed!) upgrades seamlessly into `handsfree_recording` and enables Escape grab.
 *     Pressing Escape (stop_key) commits and returns to idle (releasing Escape grab).
 *
 * - Pause / Resume:
 *     While paused, hotkey trigger events are ignored cleanly.
 */
export class DictationStateMachine {
  private state: DictationState = "idle";
  private mode: TriggerMode | null = null;
  private triggerDownAt = 0;
  private firstTapDurationMs = 0;
  private config: HotkeyConfig;

  constructor(config: HotkeyConfig) {
    this.config = { ...config };
  }

  updateConfig(config: HotkeyConfig): void {
    this.config = { ...config };
  }

  getState(): DictationState {
    return this.state;
  }

  getMode(): TriggerMode | null {
    return this.mode;
  }

  isPaused(): boolean {
    return this.state === "paused";
  }

  handleEvent(event: HotkeyInputEvent): StateMachineEffect[] {
    const now = event.ts ?? Date.now();
    const effects: StateMachineEffect[] = [];

    switch (event.type) {
      case "pause": {
        if (this.state === "paused") return effects;
        if (this.isSessionActive()) {
          effects.push({ type: "clear_double_tap_timeout" });
          effects.push({ type: "set_grab_escape", enabled: false });
          effects.push({ type: "cancel_session", reason: "paused" });
        }
        this.state = "paused";
        this.mode = null;
        return effects;
      }

      case "resume": {
        if (this.state === "paused") {
          this.state = "idle";
          this.mode = null;
        }
        return effects;
      }

      case "toggle_pause": {
        return this.handleEvent({
          type: this.state === "paused" ? "resume" : "pause",
          ts: now,
        });
      }

      case "trigger_down": {
        if (this.state === "paused" || this.state === "committing") {
          return effects;
        }

        // Second tap within double-tap window -> upgrade seamlessly to Hands-Free!
        if (this.state === "double_tap_wait") {
          this.state = "handsfree_recording";
          this.mode = "handsfree";
          effects.push({ type: "clear_double_tap_timeout" });
          effects.push({ type: "set_grab_escape", enabled: true });
          effects.push({ type: "upgrade_to_handsfree" });
          return effects;
        }

        // Already recording (key repeat or accidental press in hands-free): ignore.
        if (this.state === "ptt_recording" || this.state === "handsfree_recording") {
          return effects;
        }

        // Idle -> Start Push-to-Talk immediately (T=0 ms audio pre-buffering!).
        this.state = "ptt_recording";
        this.mode = "ptt";
        this.triggerDownAt = now;
        this.firstTapDurationMs = 0;
        effects.push({ type: "start_session", mode: "ptt" });
        return effects;
      }

      case "trigger_up": {
        if (this.state !== "ptt_recording") {
          // Note: In handsfree_recording, releasing the 2nd Super+V tap is expected and ignored.
          return effects;
        }

        const heldMs = Math.max(0, now - this.triggerDownAt);
        if (heldMs >= this.config.holdThresholdMs) {
          // Clear Push-to-Talk hold -> commit immediately with zero double-tap delay.
          this.state = "committing";
          effects.push({ type: "commit_session" });
          return effects;
        }

        // Short tap -> keep audio stream warm briefly waiting for 2nd V tap.
        this.firstTapDurationMs = heldMs;
        this.state = "double_tap_wait";
        effects.push({
          type: "schedule_double_tap_timeout",
          delayMs: this.config.doubleTapWindowMs,
        });
        return effects;
      }

      case "stop_key": {
        if (this.state === "handsfree_recording") {
          this.state = "committing";
          effects.push({ type: "set_grab_escape", enabled: false });
          effects.push({ type: "commit_session" });
          return effects;
        }
        if (this.state === "ptt_recording" || this.state === "double_tap_wait") {
          this.state = "idle";
          this.mode = null;
          effects.push({ type: "clear_double_tap_timeout" });
          effects.push({ type: "set_grab_escape", enabled: false });
          effects.push({ type: "cancel_session", reason: "escaped" });
          return effects;
        }
        return effects;
      }

      case "cancel": {
        if (!this.isSessionActive()) return effects;
        this.state = "idle";
        this.mode = null;
        effects.push({ type: "clear_double_tap_timeout" });
        effects.push({ type: "set_grab_escape", enabled: false });
        effects.push({ type: "cancel_session", reason: "cancelled" });
        return effects;
      }

      case "handsfree_start": {
        if (this.state === "paused" || this.state === "committing") return effects;
        if (this.state === "handsfree_recording") return effects;
        if (this.state === "ptt_recording" || this.state === "double_tap_wait") {
          this.state = "handsfree_recording";
          this.mode = "handsfree";
          effects.push({ type: "clear_double_tap_timeout" });
          effects.push({ type: "set_grab_escape", enabled: true });
          effects.push({ type: "upgrade_to_handsfree" });
          return effects;
        }
        this.state = "handsfree_recording";
        this.mode = "handsfree";
        effects.push({ type: "set_grab_escape", enabled: true });
        effects.push({ type: "start_session", mode: "handsfree" });
        return effects;
      }

      case "handsfree_stop": {
        if (this.state !== "handsfree_recording") return effects;
        this.state = "committing";
        effects.push({ type: "set_grab_escape", enabled: false });
        effects.push({ type: "commit_session" });
        return effects;
      }

      case "handsfree_toggle": {
        return this.handleEvent({
          type: this.state === "handsfree_recording" ? "handsfree_stop" : "handsfree_start",
          ts: now,
        });
      }
    }
  }

  /** Called when the `double_tap_wait` timer expires without a second tap. */
  onDoubleTapTimeout(): StateMachineEffect[] {
    if (this.state !== "double_tap_wait") return [];
    if (this.firstTapDurationMs >= this.config.minTapCommitMs) {
      this.state = "committing";
      return [{ type: "commit_session" }];
    }
    this.state = "idle";
    this.mode = null;
    return [{ type: "cancel_session", reason: "accidental_short_tap" }];
  }

  /** Called by controller once final transcription & typing finish (or fail). */
  onSessionFinished(): StateMachineEffect[] {
    if (this.state === "paused") return [];
    const wasHandsfree = this.mode === "handsfree";
    this.state = "idle";
    this.mode = null;
    return wasHandsfree ? [{ type: "set_grab_escape", enabled: false }] : [];
  }

  private isSessionActive(): boolean {
    return (
      this.state === "ptt_recording" ||
      this.state === "double_tap_wait" ||
      this.state === "handsfree_recording" ||
      this.state === "committing"
    );
  }
}
