import {
  isActiveDictationState,
  type DictationState,
  type HotkeyConfig,
  type HotkeyInputEvent,
  type StateMachineEffect,
  type TriggerMode,
} from "./types.ts";

/**
 * Pure, deterministic state machine for OpenScribe dictation gestures:
 * - Push-to-Talk (hold >= holdThresholdMs): starts at T=0 ms, commits on release.
 * - Hands-Free (double-tap within doubleTapWindowMs): upgrades live stream + grabs Escape.
 * - Pause / Resume: cancels any active session and ignores triggers until resumed.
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

  private cancelEffects(reason: string): StateMachineEffect[] {
    return [
      { type: "clear_double_tap_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "cancel_session", reason },
    ];
  }

  handleEvent(event: HotkeyInputEvent): StateMachineEffect[] {
    const now = event.ts ?? Date.now();

    switch (event.type) {
      case "pause": {
        if (this.state === "paused") return [];
        const effects = isActiveDictationState(this.state) ? this.cancelEffects("paused") : [];
        this.state = "paused";
        this.mode = null;
        return effects;
      }

      case "resume":
        if (this.state === "paused") {
          this.state = "idle";
          this.mode = null;
        }
        return [];

      case "toggle_pause":
        return this.handleEvent({ type: this.state === "paused" ? "resume" : "pause", ts: now });

      case "trigger_down":
        if (this.state === "double_tap_wait") {
          this.state = "handsfree_recording";
          this.mode = "handsfree";
          return [
            { type: "clear_double_tap_timeout" },
            { type: "set_grab_escape", enabled: true },
            { type: "upgrade_to_handsfree" },
          ];
        }
        if (this.state !== "idle") return [];
        this.state = "ptt_recording";
        this.mode = "ptt";
        this.triggerDownAt = now;
        this.firstTapDurationMs = 0;
        return [{ type: "start_session", mode: "ptt" }];

      case "trigger_up": {
        if (this.state !== "ptt_recording") return [];
        const heldMs = Math.max(0, now - this.triggerDownAt);
        if (heldMs >= this.config.holdThresholdMs) {
          this.state = "committing";
          return [{ type: "commit_session" }];
        }
        this.firstTapDurationMs = heldMs;
        this.state = "double_tap_wait";
        return [{ type: "schedule_double_tap_timeout", delayMs: this.config.doubleTapWindowMs }];
      }

      case "stop_key":
        if (this.state === "handsfree_recording") {
          this.state = "committing";
          return [{ type: "set_grab_escape", enabled: false }, { type: "commit_session" }];
        }
        if (this.state === "ptt_recording" || this.state === "double_tap_wait") {
          this.state = "idle";
          this.mode = null;
          return this.cancelEffects("escaped");
        }
        return [];

      case "cancel":
        if (!isActiveDictationState(this.state)) return [];
        this.state = "idle";
        this.mode = null;
        return this.cancelEffects("cancelled");

      case "handsfree_start":
        if (this.state === "paused" || this.state === "committing" || this.state === "handsfree_recording") {
          return [];
        }
        if (this.state === "ptt_recording" || this.state === "double_tap_wait") {
          this.state = "handsfree_recording";
          this.mode = "handsfree";
          return [
            { type: "clear_double_tap_timeout" },
            { type: "set_grab_escape", enabled: true },
            { type: "upgrade_to_handsfree" },
          ];
        }
        this.state = "handsfree_recording";
        this.mode = "handsfree";
        return [{ type: "set_grab_escape", enabled: true }, { type: "start_session", mode: "handsfree" }];

      case "handsfree_stop":
        if (this.state !== "handsfree_recording") return [];
        this.state = "committing";
        return [{ type: "set_grab_escape", enabled: false }, { type: "commit_session" }];

      case "handsfree_toggle":
        return this.handleEvent({
          type: this.state === "handsfree_recording" ? "handsfree_stop" : "handsfree_start",
          ts: now,
        });
    }
  }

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

  onSessionFinished(): StateMachineEffect[] {
    if (this.state === "paused") return [];
    const wasHandsfree = this.mode === "handsfree";
    this.state = "idle";
    this.mode = null;
    return wasHandsfree ? [{ type: "set_grab_escape", enabled: false }] : [];
  }
}
