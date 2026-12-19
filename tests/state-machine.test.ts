import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { DictationStateMachine } from "../src/core/state-machine.ts";

describe("DictationStateMachine", () => {
  test("Push-to-Talk hold starts at T=0ms and commits immediately on release", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);

    const down = sm.handleEvent({ type: "trigger_down", ts: 1000 });
    expect(sm.getState()).toBe("ptt_recording");
    expect(down).toEqual([{ type: "start_session", mode: "ptt" }]);

    // Held for 600ms (>= 250ms holdThresholdMs) -> immediate commit, no double-tap wait
    const up = sm.handleEvent({ type: "trigger_up", ts: 1600 });
    expect(sm.getState()).toBe("committing");
    expect(up).toEqual([{ type: "commit_session" }]);

    sm.onSessionFinished();
    expect(sm.getState()).toBe("idle");
  });

  test("Super+Double-V upgrades live audio stream into Hands-Free and Escape commits", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);

    // 1st quick tap (80ms)
    expect(sm.handleEvent({ type: "trigger_down", ts: 1000 })).toEqual([
      { type: "start_session", mode: "ptt" },
    ]);
    expect(sm.handleEvent({ type: "trigger_up", ts: 1080 })).toEqual([
      { type: "schedule_double_tap_timeout", delayMs: 350 },
    ]);
    expect(sm.getState()).toBe("double_tap_wait");

    // 2nd press within 350ms -> seamlessly upgrades to Hands-Free + grabs Escape
    const secondDown = sm.handleEvent({ type: "trigger_down", ts: 1220 });
    expect(sm.getState()).toBe("handsfree_recording");
    expect(sm.getMode()).toBe("handsfree");
    expect(secondDown).toEqual([
      { type: "clear_double_tap_timeout" },
      { type: "set_grab_escape", enabled: true },
      { type: "upgrade_to_handsfree" },
    ]);

    // Releasing the 2nd Super+V tap must NOT stop hands-free listening
    expect(sm.handleEvent({ type: "trigger_up", ts: 1300 })).toEqual([]);
    expect(sm.getState()).toBe("handsfree_recording");

    // Pressing Escape commits and releases Escape grab
    const esc = sm.handleEvent({ type: "stop_key", ts: 5000 });
    expect(sm.getState()).toBe("committing");
    expect(esc).toEqual([
      { type: "set_grab_escape", enabled: false },
      { type: "commit_session" },
    ]);

    sm.onSessionFinished();
    expect(sm.getState()).toBe("idle");
  });

  test("Accidental short single tap (< minTapCommitMs) cancels cleanly after timeout", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);
    sm.handleEvent({ type: "trigger_down", ts: 1000 });
    sm.handleEvent({ type: "trigger_up", ts: 1060 }); // 60ms tap
    expect(sm.getState()).toBe("double_tap_wait");

    const timeoutEffects = sm.onDoubleTapTimeout();
    expect(sm.getState()).toBe("idle");
    expect(timeoutEffects).toEqual([
      { type: "cancel_session", reason: "accidental_short_tap" },
    ]);
  });

  test("Medium single tap (>= minTapCommitMs, < holdThresholdMs) commits on timeout", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);
    sm.handleEvent({ type: "trigger_down", ts: 1000 });
    sm.handleEvent({ type: "trigger_up", ts: 1200 }); // 200ms tap
    expect(sm.getState()).toBe("double_tap_wait");

    const timeoutEffects = sm.onDoubleTapTimeout();
    expect(sm.getState()).toBe("committing");
    expect(timeoutEffects).toEqual([{ type: "commit_session" }]);
  });

  test("Pause cancels active session and ignores triggers until resumed", () => {
    const sm = new DictationStateMachine(DEFAULT_CONFIG.hotkey);
    sm.handleEvent({ type: "handsfree_start", ts: 1000 });
    expect(sm.getState()).toBe("handsfree_recording");

    const paused = sm.handleEvent({ type: "pause", ts: 1500 });
    expect(sm.getState()).toBe("paused");
    expect(paused).toEqual([
      { type: "clear_double_tap_timeout" },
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
