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
 * - Unified shortcut (`Super+V`): starts capturing immediately at T=0 ms in Hands-Free mode.
 *   - Release before `holdThresholdMs` (default 500 ms) -> stays in Hands-Free (stop with Escape or Super+V).
 *   - Keep holding past `holdThresholdMs` -> switches seamlessly to Push-to-Talk (release commits).
 * - Explicit `ptt_start` / `ptt_end` (Mini UI Push-to-Talk button & CLI) -> immediate Push-to-Talk.
 * - Pause / Resume: cancels any active session and ignores triggers until resumed.
 */
export class DictationStateMachine {
  private state: DictationState = "idle";
  private mode: TriggerMode | null = null;
  private triggerHeld = false;
  private config: HotkeyConfig;

  constructor(config: HotkeyConfig) {
    this.config = { ...config };
  }

  updateConfig(config: HotkeyConfig): void {
    this.config = { ...config };
  }

  getState(): DictationState { return this.state; }
  getMode(): TriggerMode | null { return this.mode; }
  isPaused(): boolean { return this.state === "paused"; }

  private startRecording(mode: TriggerMode, held: boolean, holdTimerMs?: number): StateMachineEffect[] {
    this.state = mode === "ptt" ? "ptt_recording" : "handsfree_recording";
    this.mode = mode;
    this.triggerHeld = held;
    const effects: StateMachineEffect[] = [
      { type: "set_grab_escape", enabled: true },
      { type: "start_session", mode },
    ];
    if (holdTimerMs !== undefined) effects.push({ type: "schedule_hold_timeout", delayMs: holdTimerMs });
    return effects;
  }

  private commit(): StateMachineEffect[] {
    this.state = "committing";
    this.triggerHeld = false;
    return [
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "commit_session" },
    ];
  }

  private cancel(reason: string, nextState: "idle" | "paused" = "idle"): StateMachineEffect[] {
    const wasActive = isActiveDictationState(this.state);
    this.state = nextState;
    this.mode = null;
    this.triggerHeld = false;
    if (!wasActive) return [];
    return [
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "cancel_session", reason },
    ];
  }

  handleEvent(event: HotkeyInputEvent): StateMachineEffect[] {
    switch (event.type) {
      case "pause":
        return this.state === "paused" ? [] : this.cancel("paused", "paused");

      case "resume":
        if (this.state === "paused") {
          this.state = "idle";
          this.mode = null;
          this.triggerHeld = false;
        }
        return [];

      case "toggle_pause":
        return this.handleEvent({ type: this.state === "paused" ? "resume" : "pause" });

      case "trigger_down":
        if (this.state === "handsfree_recording" && !this.triggerHeld) return this.commit();
        return this.state === "idle"
          ? this.startRecording("handsfree", true, this.config.holdThresholdMs)
          : [];

      case "trigger_up":
        if (this.state === "handsfree_recording" && this.triggerHeld) {
          this.triggerHeld = false;
          return [{ type: "clear_hold_timeout" }];
        }
        if (this.state === "ptt_recording") return this.commit();
        this.triggerHeld = false;
        return [];

      case "ptt_start":
        return this.state === "idle" ? this.startRecording("ptt", true) : [];

      case "ptt_end":
        return this.state === "ptt_recording" ? this.commit() : [];

      case "stop_key":
        if (this.state === "handsfree_recording" && !this.triggerHeld) return this.commit();
        return this.state === "handsfree_recording" || this.state === "ptt_recording"
          ? this.cancel("escaped")
          : [];

      case "cancel":
        return this.cancel("cancelled");

      case "handsfree_start":
        if (this.state === "idle") return this.startRecording("handsfree", false);
        if (this.state === "ptt_recording") {
          this.state = "handsfree_recording";
          this.mode = "handsfree";
          this.triggerHeld = false;
          return [{ type: "clear_hold_timeout" }, { type: "set_session_mode", mode: "handsfree" }];
        }
        return [];

      case "handsfree_stop":
        return this.state === "handsfree_recording" ? this.commit() : [];

      case "handsfree_toggle":
        return this.handleEvent({
          type: this.state === "handsfree_recording" ? "handsfree_stop" : "handsfree_start",
        });
    }
  }

  onHoldTimeout(): StateMachineEffect[] {
    if (this.state !== "handsfree_recording" || !this.triggerHeld) return [];
    this.state = "ptt_recording";
    this.mode = "ptt";
    return [{ type: "set_session_mode", mode: "ptt" }];
  }

  onSessionFinished(): StateMachineEffect[] {
    if (this.state === "paused") return [];
    const wasRecording = this.state === "handsfree_recording" || this.state === "ptt_recording";
    this.state = "idle";
    this.mode = null;
    this.triggerHeld = false;
    return wasRecording
      ? [{ type: "clear_hold_timeout" }, { type: "set_grab_escape", enabled: false }]
      : [];
  }
}
