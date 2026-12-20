import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { DictationStateMachine } from "../src/core/state-machine.ts";

describe("DictationStateMachine", () => {
  test("Tap Super+V starts Hands-Free at T=0ms, stays listening on early release, and commits on Escape", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);

    const down = sm.handleEvent({ type: "trigger_down", ts: 1000 });
    expect(sm.getState()).toBe("handsfree_recording");
    expect(sm.getMode()).toBe("handsfree");
    expect(down).toEqual([
      { type: "set_grab_escape", enabled: true },
      { type: "start_session", mode: "handsfree" },
      { type: "schedule_hold_timeout", delayMs: 500 },
    ]);

    // Release before holdThresholdMs -> clears hold timer and stays in Hands-Free!
    const up = sm.handleEvent({ type: "trigger_up", ts: 1120 });
    expect(sm.getState()).toBe("handsfree_recording");
    expect(sm.getMode()).toBe("handsfree");
    expect(up).toEqual([{ type: "clear_hold_timeout" }]);

    // Late timeout callback (if raced) is a no-op once released
    expect(sm.onHoldTimeout()).toEqual([]);
    expect(sm.getState()).toBe("handsfree_recording");

    // Pressing Escape commits and releases Escape grab
    const esc = sm.handleEvent({ type: "stop_key", ts: 5000 });
    expect(sm.getState()).toBe("committing");
    expect(esc).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "commit_session" },
    ]);

    expect(sm.onSessionFinished()).toEqual([]);
    expect(sm.getState()).toBe("idle");

    // Unexpected session end while still recording clears hold timeout & releases Escape grab
    sm.handleEvent({ type: "trigger_down", ts: 6000 });
    expect(sm.onSessionFinished()).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
    ]);
    expect(sm.getState()).toBe("idle");
  });

  test("Second Super+V tap also commits and stops active Hands-Free session", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);

    sm.handleEvent({ type: "trigger_down", ts: 1000 });
    sm.handleEvent({ type: "trigger_up", ts: 1090 });
    expect(sm.getState()).toBe("handsfree_recording");

    const stopDown = sm.handleEvent({ type: "trigger_down", ts: 4000 });
    expect(sm.getState()).toBe("committing");
    expect(stopDown).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "commit_session" },
    ]);

    // Releasing the stop tap does nothing
    expect(sm.handleEvent({ type: "trigger_up", ts: 4080 })).toEqual([]);
  });

  test("Holding Super+V past holdThresholdMs transitions seamlessly to Push-to-Talk and commits on release", () => {
    const sm = new DictationStateMachine({ ...DEFAULT_CONFIG.hotkey, holdThresholdMs: 700 });

    const down = sm.handleEvent({ type: "trigger_down", ts: 1000 });
    expect(sm.getState()).toBe("handsfree_recording");
    expect(down).toEqual([
      { type: "set_grab_escape", enabled: true },
      { type: "start_session", mode: "handsfree" },
      { type: "schedule_hold_timeout", delayMs: 700 },
    ]);

    // Hold timer fires while V is still down -> seamless mode switch to Push-to-Talk!
    const hold = sm.onHoldTimeout();
    expect(sm.getState()).toBe("ptt_recording");
    expect(sm.getMode()).toBe("ptt");
    expect(hold).toEqual([{ type: "set_session_mode", mode: "ptt" }]);

    // Releasing V commits immediately
    const up = sm.handleEvent({ type: "trigger_up", ts: 2500 });
    expect(sm.getState()).toBe("committing");
    expect(up).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "commit_session" },
    ]);

    expect(sm.onSessionFinished()).toEqual([]);
    expect(sm.getState()).toBe("idle");
  });

  test("Escape cancels cleanly when pressed while still holding trigger (before or after hold timeout)", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);

    // Before hold timeout
    sm.handleEvent({ type: "trigger_down", ts: 1000 });
    expect(sm.handleEvent({ type: "stop_key", ts: 1150 })).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "cancel_session", reason: "escaped" },
    ]);
    expect(sm.getState()).toBe("idle");
    expect(sm.handleEvent({ type: "trigger_up", ts: 1200 })).toEqual([]);

    // After hold timeout (ptt_recording)
    sm.handleEvent({ type: "trigger_down", ts: 2000 });
    sm.onHoldTimeout();
    expect(sm.getState()).toBe("ptt_recording");
    expect(sm.handleEvent({ type: "stop_key", ts: 2600 })).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "cancel_session", reason: "escaped" },
    ]);
    expect(sm.getState()).toBe("idle");
  });

  test("Explicit ptt_start / ptt_end (UI button & CLI) commits immediately on release regardless of holdThresholdMs", () => {
    const sm = new DictationStateMachine({ ...DEFAULT_CONFIG.hotkey, holdThresholdMs: 2000 });

    const start = sm.handleEvent({ type: "ptt_start", ts: 1000 });
    expect(sm.getState()).toBe("ptt_recording");
    expect(start).toEqual([
      { type: "set_grab_escape", enabled: true },
      { type: "start_session", mode: "ptt" },
    ]);

    const end = sm.handleEvent({ type: "ptt_end", ts: 1150 });
    expect(sm.getState()).toBe("committing");
    expect(end).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "commit_session" },
    ]);
  });

  test("Pause cancels active session and ignores triggers until resumed", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);
    sm.handleEvent({ type: "handsfree_start", ts: 1000 });
    expect(sm.getState()).toBe("handsfree_recording");

    const paused = sm.handleEvent({ type: "pause", ts: 1500 });
    expect(sm.getState()).toBe("paused");
    expect(paused).toEqual([
      { type: "clear_hold_timeout" },
      { type: "set_grab_escape", enabled: false },
      { type: "cancel_session", reason: "paused" },
    ]);

    // Triggers ignored while paused
    expect(sm.handleEvent({ type: "trigger_down", ts: 2000 })).toEqual([]);
    expect(sm.getState()).toBe("paused");

    sm.handleEvent({ type: "resume", ts: 2500 });
    expect(sm.getState()).toBe("idle");
  });
});
