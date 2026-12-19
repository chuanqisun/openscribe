import { describe, expect, test } from "bun:test";
import type { AudioBackend } from "../src/audio/backend.ts";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { OpenScribeController } from "../src/core/controller.ts";
import { SecretStore } from "../src/core/secrets.ts";
import type { InputBackend } from "../src/input/backend.ts";
import type { SttProvider } from "../src/stt/provider.ts";

describe("OpenScribeController live segment flushing", () => {
  test("flushes finished segments immediately into the focused input box during active dictation without duplicating at end", async () => {
    const typedCalls: string[] = [];

    const mockAudio: AudioBackend = {
      name: "pipewire",
      async isAvailable() { return true; },
      async listDevices() { return []; },
      startCapture(opts) {
        const timer = setInterval(() => opts.onChunk(new Uint8Array(640), 0.3), 15);
        return {
          async stop() { clearInterval(timer); },
          abort() { clearInterval(timer); },
        };
      },
    };

    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((r) => (releaseSession = r));

    const mockStt: SttProvider = {
      id: "mock",
      async transcribeStream(opts) {
        opts.onCommittedSegment?.("First sentence.");
        await Bun.sleep(20);
        // Verify segment 1 was already flushed BEFORE dictation ends!
        expect(typedCalls).toEqual(["First sentence."]);

        opts.onCommittedSegment?.("Second sentence.");
        await sessionGate;
        return {
          text: "First sentence. Second sentence.",
          segments: ["First sentence.", "Second sentence."],
          connectMs: 10,
          flushToCommitMs: 20,
          bytesTransmitted: 1280,
          chunksSent: 2,
        };
      },
    };

    const mockInput: InputBackend = {
      isConnected: () => true,
      getStatus: () => ({ connected: true, grabbedNames: ["Test Kbd"], deniedNames: [] }),
      start() {},
      stop() {},
      updateBinding() {},
      setGrabEscape() {},
      rescan() {},
      async typeText(text) {
        typedCalls.push(text);
        return { injected: true, method: "uinput" };
      },
    };

    const secretStore = new SecretStore({ env: { ELEVENLABS_API_KEY: "test_key" } });
    const config = structuredClone(DEFAULT_CONFIG);
    config.audio.trailingTailMs = 0;

    const controller = new OpenScribeController({
      config,
      audioBackend: mockAudio,
      sttProvider: mockStt,
      secretStore,
      inputBackend: mockInput,
    });

    await controller.init();
    controller.dispatch({ type: "trigger_down", ts: 1000 });

    await Bun.sleep(45);
    // Still actively recording PTT, yet both finished sentences already flushed cleanly!
    expect(controller.getSnapshot().state).toBe("ptt_recording");
    expect(typedCalls).toEqual(["First sentence.", " Second sentence."]);

    // End dictation -> must NOT re-type already flushed text!
    releaseSession();
    controller.dispatch({ type: "trigger_up", ts: 2000 });
    await Bun.sleep(30);

    expect(typedCalls).toEqual(["First sentence.", " Second sentence."]);
    expect(controller.getSnapshot().state).toBe("idle");
    expect(controller.getSnapshot().lastTranscript).toBe("First sentence. Second sentence.");
    controller.shutdown();
  });

  test("hands-free keeps listening across multiple turn/VAD flushes and WS drops until Escape", async () => {
    const typedCalls: string[] = [];
    const committedSeqs: number[] = [];
    let captureAborts = 0;
    let captureStops = 0;

    const mockAudio: AudioBackend = {
      name: "pipewire",
      async isAvailable() { return true; },
      async listDevices() { return []; },
      startCapture(opts) {
        const timer = setInterval(() => opts.onChunk(new Uint8Array(640), 0.3), 15);
        return {
          async stop() { captureStops++; clearInterval(timer); },
          abort() { captureAborts++; clearInterval(timer); },
        };
      },
    };

    let attempt = 0;
    let finishSecondStream!: () => void;
    const secondStreamGate = new Promise<void>((r) => (finishSecondStream = r));

    const mockStt: SttProvider = {
      id: "mock",
      async transcribeStream(opts) {
        attempt++;
        if (attempt === 1) {
          // Turn 1 flushes, then server drops WS on silence timeout (insufficient_audio_activity)
          opts.onCommittedSegment?.("Turn one.");
          await Bun.sleep(15);
          throw new Error("insufficient_audio_activity: idle silence");
        }
        // Reconnected stream flushes turn 2 and keeps listening until Escape
        opts.onCommittedSegment?.("Turn two.");
        await secondStreamGate;
        opts.onCommittedSegment?.("Turn three.");
        return {
          text: "Turn two. Turn three.",
          segments: ["Turn two.", "Turn three."],
          connectMs: 12,
          flushToCommitMs: 18,
          bytesTransmitted: 2560,
          chunksSent: 4,
        };
      },
    };

    const mockInput: InputBackend = {
      isConnected: () => true,
      getStatus: () => ({ connected: true, grabbedNames: ["Test Kbd"], deniedNames: [] }),
      start() {},
      stop() {},
      updateBinding() {},
      setGrabEscape() {},
      rescan() {},
      async typeText(text) {
        typedCalls.push(text);
        return { injected: true, method: "uinput" };
      },
    };

    const secretStore = new SecretStore({ env: { ELEVENLABS_API_KEY: "test_key" } });
    const config = structuredClone(DEFAULT_CONFIG);
    config.audio.trailingTailMs = 0;
    config.elevenlabs.handsFreeCommitStrategy = "turn_prediction";

    const controller = new OpenScribeController({
      config,
      audioBackend: mockAudio,
      sttProvider: mockStt,
      secretStore,
      inputBackend: mockInput,
    });

    controller.subscribe((snap) => {
      if (snap.lastCommitted && !committedSeqs.includes(snap.lastCommitted.seq)) {
        committedSeqs.push(snap.lastCommitted.seq);
      }
    });

    await controller.init();
    controller.dispatch({ type: "handsfree_start" });

    // Wait for Turn 1 + WS silence drop + auto-reconnect + Turn 2
    await Bun.sleep(360);

    // STILL actively listening in handsfree_recording! Never exited!
    expect(controller.getSnapshot().state).toBe("handsfree_recording");
    expect(attempt).toBe(2);
    expect(captureStops).toBe(0);
    expect(captureAborts).toBe(0);
    expect(typedCalls).toEqual(["Turn one.", " Turn two."]);
    expect(committedSeqs).toEqual([1, 2]);

    // Now user presses Escape -> commits final Turn 3 and stops cleanly
    finishSecondStream();
    controller.dispatch({ type: "stop_key" });
    await Bun.sleep(40);

    expect(controller.getSnapshot().state).toBe("idle");
    expect(captureStops).toBe(1);
    expect(typedCalls).toEqual(["Turn one.", " Turn two.", " Turn three."]);
    expect(committedSeqs).toEqual([1, 2, 3]);
    controller.shutdown();
  });

  test("skips uinput injection while OpenScribe window itself is focused (prevents Space clicking Stop)", async () => {
    const typedCalls: string[] = [];
    const mockAudio: AudioBackend = {
      name: "pipewire",
      async isAvailable() { return true; },
      async listDevices() { return []; },
      startCapture(opts) {
        const timer = setInterval(() => opts.onChunk(new Uint8Array(640), 0.2), 15);
        return { async stop() { clearInterval(timer); }, abort() { clearInterval(timer); } };
      },
    };
    const mockStt: SttProvider = {
      id: "mock",
      async transcribeStream(opts) {
        opts.onCommittedSegment?.("Hello world with spaces");
        return { text: "Hello world with spaces", segments: ["Hello world with spaces"], connectMs: 5, flushToCommitMs: 5, bytesTransmitted: 640, chunksSent: 1 };
      },
    };
    const mockInput: InputBackend = {
      isConnected: () => true,
      getStatus: () => ({ connected: true, grabbedNames: ["Test Kbd"], deniedNames: [] }),
      start() {}, stop() {}, updateBinding() {}, setGrabEscape() {}, rescan() {},
      async typeText(text) { typedCalls.push(text); return { injected: true, method: "uinput" }; },
    };

    const config = structuredClone(DEFAULT_CONFIG);
    config.audio.trailingTailMs = 0;
    const controller = new OpenScribeController({
      config,
      audioBackend: mockAudio,
      sttProvider: mockStt,
      secretStore: new SecretStore({ env: { ELEVENLABS_API_KEY: "test_key" } }),
      inputBackend: mockInput,
    });
    await controller.init();
    controller.setUiWindowFocused(true);
    controller.dispatch({ type: "trigger_down", ts: 1000 });
    await Bun.sleep(40);
    controller.dispatch({ type: "trigger_up", ts: 2000 });
    await Bun.sleep(40);

    expect(typedCalls).toEqual([]);
    expect(controller.getSnapshot().lastCommitted?.text).toBe("Hello world with spaces");
    controller.shutdown();
  });
});
