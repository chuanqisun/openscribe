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
});
