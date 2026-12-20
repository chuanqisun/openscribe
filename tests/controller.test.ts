import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { startApiServer, tryHandoffToRunningDaemon } from "../src/api/server.ts";
import type { AudioBackend } from "../src/audio/backend.ts";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { OpenScribeController } from "../src/core/controller.ts";
import { joinPath } from "../src/core/paths.ts";
import { installDesktopIntegration } from "../src/core/runtime.ts";
import { SecretStore } from "../src/core/secrets.ts";
import { SetupManager, formatGitDescribe } from "../src/core/setup.ts";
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
    controller.dispatch({ type: "stop_key" });
    await Bun.sleep(35);
    finishSecondStream();
    await Bun.sleep(40);

    expect(controller.getSnapshot().state).toBe("idle");
    expect(captureStops).toBe(1);
    expect(typedCalls).toEqual(["Turn one.", " Turn two.", " Turn three."]);
    expect(committedSeqs).toEqual([1, 2, 3]);
    expect(controller.getSnapshot().metrics.endToFinalMs).toBeGreaterThanOrEqual(25);
    controller.clearTranscript();
    expect(controller.getSnapshot().metrics.endToFinalMs).toBeNull();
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

  test("tracks WS window focus per client and isolates RMS traffic from role=osd clients", async () => {
    const typedCalls: string[] = [];
    let stateEmits = 0;
    let rmsEmits = 0;

    const mockAudio: AudioBackend = {
      name: "pipewire",
      async isAvailable() { return true; },
      async listDevices() { return []; },
      startCapture(opts) {
        const timer = setInterval(() => opts.onChunk(new Uint8Array(640), 0.42), 20);
        return { async stop() { clearInterval(timer); }, abort() { clearInterval(timer); } };
      },
    };
    const mockStt: SttProvider = {
      id: "mock",
      async transcribeStream(opts) {
        const reader = opts.audioStream.getReader();
        try {
          let count = 0;
          while (true) {
            const { done } = await reader.read();
            if (done) break;
            count++;
            opts.onMetrics?.({ chunksSent: count, bytesTransmitted: count * 640 });
            if (count === 2) opts.onCommittedSegment?.("Focused test");
          }
        } finally {
          reader.releaseLock();
        }
        return { text: "Focused test", segments: ["Focused test"], connectMs: 5, flushToCommitMs: 5, bytesTransmitted: 1280, chunksSent: 2 };
      },
    };
    const mockInput: InputBackend = {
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
    controller.subscribe(() => stateEmits++);
    controller.subscribeRms(() => rmsEmits++);

    const api = await startApiServer({ controller, port: 0, writeRuntimeFile: false });
    const uiWs = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${api.token}`);
    const osdWs = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${api.token}&role=osd`);
    let uiRmsFrames = 0;
    let osdRmsFrames = 0;

    try {
      await Promise.all([
        new Promise((r) => (uiWs.onopen = r)),
        new Promise((r) => (osdWs.onopen = r)),
      ]);
      uiWs.onmessage = (ev) => {
        if ((JSON.parse(String(ev.data)) as { type?: string }).type === "rms") uiRmsFrames++;
      };
      osdWs.onmessage = (ev) => {
        if ((JSON.parse(String(ev.data)) as { type?: string }).type === "rms") osdRmsFrames++;
      };

      // Focus Mini UI then close its WS without blur while OSD stays open
      uiWs.send(JSON.stringify({ type: "ui_window_focus", focused: true }));
      await Bun.sleep(25);
      uiWs.close();
      await Bun.sleep(40);

      // Reopen a second UI client unfocused to verify RMS delivery vs OSD isolation
      const uiWs2 = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${api.token}`);
      await new Promise((r) => (uiWs2.onopen = r));
      uiWs2.onmessage = (ev) => {
        if ((JSON.parse(String(ev.data)) as { type?: string }).type === "rms") uiRmsFrames++;
      };

      controller.dispatch({ type: "trigger_down", ts: 1000 });
      await Bun.sleep(160);
      controller.dispatch({ type: "trigger_up", ts: 2000 });
      await Bun.sleep(60);
      uiWs2.close();

      // Text MUST be injected because the focused UI WS already closed!
      expect(typedCalls).toEqual(["Focused test"]);
      // High-frequency audio chunks went to RMS channel, NOT semantic state broadcasts
      expect(rmsEmits).toBeGreaterThanOrEqual(5);
      expect(stateEmits).toBeLessThanOrEqual(6);
      expect(uiRmsFrames).toBeGreaterThanOrEqual(4);
      expect(osdRmsFrames).toBe(0);
    } finally {
      osdWs.close();
      controller.shutdown();
      await api.stop();
    }
  });

  test("single-instance handoff opens existing UI with activation token and ignores stale runtime files", async () => {
    const openedTokens: Array<string | undefined> = [];
    const controller = new OpenScribeController({
      config: structuredClone(DEFAULT_CONFIG),
      audioBackend: null,
      sttProvider: {
        id: "mock",
        async transcribeStream() {
          return { text: "", segments: [], connectMs: 0, flushToCommitMs: 0, bytesTransmitted: 0, chunksSent: 0 };
        },
      },
      secretStore: new SecretStore({ env: { ELEVENLABS_API_KEY: "test_key" } }),
      inputBackend: {
        getStatus: () => ({ connected: false, grabbedNames: [], deniedNames: [] }),
        start() {}, stop() {}, updateBinding() {}, setGrabEscape() {}, rescan() {},
        async typeText() { return { injected: false, method: "none" }; },
      },
    });
    await controller.init();

    const api = await startApiServer({
      controller,
      port: 0,
      writeRuntimeFile: false,
      onOpenUi: (tok) => openedTokens.push(tok),
    });
    const runtimePath = `/tmp/openscribe-rt-${Date.now()}.json`;

    try {
      await Bun.write(
        runtimePath,
        JSON.stringify({ port: api.port, url: api.url, token: api.token, pid: 4242 }),
      );

      // With openUi=true, forwards Wayland activation token and returns live PID
      const pid1 = await tryHandoffToRunningDaemon({
        openUi: true,
        activationToken: "xdg-tok-123",
        runtimePath,
      });
      expect(pid1).toBe(4242);
      expect(openedTokens).toEqual(["xdg-tok-123"]);

      // With openUi=false, detects live daemon without opening UI
      const pid2 = await tryHandoffToRunningDaemon({ openUi: false, runtimePath });
      expect(pid2).toBe(4242);
      expect(openedTokens).toEqual(["xdg-tok-123"]);

      // After daemon stops, stale runtime file yields null so a fresh daemon can start
      await api.stop();
      const stale = await tryHandoffToRunningDaemon({ openUi: true, runtimePath });
      expect(stale).toBeNull();
    } finally {
      controller.shutdown();
      await api.stop().catch(() => {});
      await Bun.file(runtimePath).delete().catch(() => {});
    }
  });

  test("SetupManager toggles XDG autostart desktop entry cleanly", async () => {
    const tmpHome = `/tmp/openscribe-auto-${Date.now()}`;
    const mgr = new SetupManager({ homeDir: tmpHome, configHome: joinPath(tmpHome, ".config") });
    try {
      expect(await mgr.isAutostartEnabled()).toBe(false);

      await mgr.setAutostart(true);
      expect(await mgr.isAutostartEnabled()).toBe(true);
      const desktop = await Bun.file(mgr.getAutostartPath()).text();
      expect(desktop).toContain("X-GNOME-Autostart-enabled=true");
      expect(desktop).toContain("Name=OpenScribe");

      // Prefer installed ~/.local/bin/openscribe when present
      const fakeBin = joinPath(tmpHome, ".local", "bin", "openscribe");
      await Bun.write(fakeBin, "#!/bin/sh\n", { createPath: true });
      await mgr.setAutostart(true);
      expect(await Bun.file(mgr.getAutostartPath()).text()).toContain(`Exec=${fakeBin}`);

      await mgr.setAutostart(false);
      expect(await mgr.isAutostartEnabled()).toBe(false);
      expect(await Bun.file(mgr.getAutostartPath()).exists()).toBe(false);

      const status = await mgr.getStatus({ connected: false, grabbedNames: [], deniedNames: [] });
      expect(status.app.version).toMatch(/^(.+ \([0-9a-f]{7,}\)|[0-9a-f]{7,})$/);
      expect(status.app.repoUrl).toBe("https://github.com/chuanqisun/openscribe");
      expect(formatGitDescribe("v1.0.0-0-g70c975b")).toBe("v1.0.0 (70c975b)");
      expect(formatGitDescribe("v1.0.0-3-g70c975b")).toBe("v1.0.0+3 (70c975b)");
      expect(formatGitDescribe("70c975b")).toBe("70c975b");

      // installDesktopIntegration heals any broken GNOME OSD symlink across binary <-> source migrations
      const osdLink = joinPath(tmpHome, ".local", "share", "gnome-shell", "extensions", "openscribe-osd@openscribe.dev");
      await $`mkdir -p ${joinPath(tmpHome, ".local", "share", "gnome-shell", "extensions")} && ln -sfn /nonexistent/old/shell/gnome-osd ${osdLink}`.quiet();
      await installDesktopIntegration({ homeDir: tmpHome, configHome: joinPath(tmpHome, ".config"), autostart: true });
      const healed = (await $`readlink -f ${osdLink}`.text()).trim();
      expect(healed.endsWith("/shell/gnome-osd")).toBe(true);
      expect(await Bun.file(joinPath(tmpHome, ".local", "bin", "openscribe-ctl")).exists()).toBe(true);
      expect(await Bun.file(joinPath(tmpHome, ".local", "share", "icons", "hicolor", "scalable", "apps", "openscribe.svg")).exists()).toBe(true);
      expect(await Bun.file(joinPath(tmpHome, ".local", "share", "applications", "openscribe.desktop")).exists()).toBe(true);
      expect(await mgr.isAutostartEnabled()).toBe(true);
    } finally {
      await $`rm -rf ${tmpHome}`.nothrow().quiet();
    }
  });

  test("Everyone + Names mode updates speakerMode, applies retroactive transcript rewrites, and injects prefixed speaker turns", async () => {
    const tmpCfg = `/tmp/openscribe-cfg-${Date.now()}`;
    const prevXdg = Bun.env.XDG_CONFIG_HOME;
    Bun.env.XDG_CONFIG_HOME = tmpCfg;
    const typedCalls: string[] = [];

    const mockAudio: AudioBackend = {
      name: "pipewire",
      async isAvailable() { return true; },
      async listDevices() { return []; },
      startCapture(opts) {
        const timer = setInterval(() => opts.onChunk(new Uint8Array(640), 0.2), 15);
        return {
          async stop() { clearInterval(timer); },
          abort() { clearInterval(timer); },
        };
      },
    };

    const mockInput: InputBackend = {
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

    let streamNum = 0;
    const mockStt: SttProvider = {
      id: "mock-diarize",
      async transcribeStream(opts) {
        streamNum++;
        if (streamNum === 1) {
          opts.onPartial?.("Speaker 1: Hi");
          opts.onCommittedSegment?.("Speaker 1: Hi, I'm Dana.");
          opts.onTranscriptUpdate?.("Speaker 1: Hi, I'm Dana.");
          await Bun.sleep(15);
          // Retroactive speaker name update!
          opts.onTranscriptUpdate?.("Dana: Hi, I'm Dana.");
          // Simulate Hands-Free stream refresh while still listening
          return {
            text: "Dana: Hi, I'm Dana.",
            segments: ["Speaker 1: Hi, I'm Dana."],
            connectMs: 10,
            flushToCommitMs: 10,
            bytesTransmitted: 640,
            chunksSent: 1,
          };
        }
        // Second stream after refresh
        opts.onCommittedSegment?.("Speaker 2: Hey Dana!");
        opts.onTranscriptUpdate?.("Speaker 2: Hey Dana!");
        const reader = opts.audioStream.getReader();
        try { while (!(await reader.read()).done) {} } finally { reader.releaseLock(); }
        return {
          text: "Speaker 2: Hey Dana!",
          segments: ["Speaker 2: Hey Dana!"],
          connectMs: 10,
          flushToCommitMs: 10,
          bytesTransmitted: 640,
          chunksSent: 1,
        };
      },
    };

    const controller = new OpenScribeController({
      config: { ...DEFAULT_CONFIG, audio: { ...DEFAULT_CONFIG.audio, trailingTailMs: 0 } },
      audioBackend: mockAudio,
      sttProvider: mockStt,
      secretStore: new SecretStore({
        env: { ELEVENLABS_API_KEY: "xi_test_key" },
        dotfilePath: joinPath(tmpCfg, "secrets.json"),
      }),
      inputBackend: mockInput,
    });

    try {
      await controller.init();
      expect(controller.getSnapshot().speakerMode).toBe("everyone");

      await controller.updateDictationOptions({ speakerMode: "everyone_with_names" });
      expect(controller.getSnapshot().speakerMode).toBe("everyone_with_names");

      await controller.updateDictationOptions({
        deviceId: "alsa_input.usb-mic",
        language: "en",
        secondaryLanguage: "zh",
        multilangMode: true,
        commitStrategy: "vad",
        noVerbatim: true,
      });
      const updatedSnap = controller.getSnapshot();
      expect(updatedSnap.activeDeviceId).toBe("alsa_input.usb-mic");
      expect(updatedSnap.language).toBe("en");
      expect(updatedSnap.secondaryLanguage).toBe("zh");
      expect(updatedSnap.multilangMode).toBe(true);
      expect(updatedSnap.commitStrategy).toBe("vad");
      expect(updatedSnap.noVerbatim).toBe(true);
      await controller.updateDictationOptions({ deviceId: "   " });
      expect(controller.getSnapshot().activeDeviceId).toBe("alsa_input.usb-mic");
      await controller.updateConfig({ audio: { ...controller.getConfig().audio, deviceId: "  " } });
      expect(controller.getSnapshot().activeDeviceId).toBe("default");

      controller.dispatch({ type: "handsfree_start" });
      await Bun.sleep(60);
      // Both streams' transcripts preserved + first stream retroactively renamed!
      expect(controller.getSnapshot().lastTranscript).toBe("Dana: Hi, I'm Dana.\nSpeaker 2: Hey Dana!");
      // Forward-only uinput got prefixed first line + newline-prefixed post-reconnect speaker!
      expect(typedCalls).toEqual(["Speaker 1: Hi, I'm Dana.", "\nSpeaker 2: Hey Dana!"]);

      controller.dispatch({ type: "stop_key" });
      await Bun.sleep(40);
      expect(controller.getSnapshot().state).toBe("idle");
      expect(controller.getSnapshot().lastTranscript).toBe("Dana: Hi, I'm Dana.\nSpeaker 2: Hey Dana!");
    } finally {
      controller.shutdown();
      if (prevXdg === undefined) delete Bun.env.XDG_CONFIG_HOME;
      else Bun.env.XDG_CONFIG_HOME = prevXdg;
      await $`rm -rf ${tmpCfg}`.nothrow().quiet();
    }
  });

  test("WS broadcasts omit lastTranscript on interim partials and for role=osd clients, while syncing Everyone + Names and Clear", async () => {
    const tmpCfg = `/tmp/openscribe-ws-slim-${Date.now()}`;
    const prevXdg = Bun.env.XDG_CONFIG_HOME;
    Bun.env.XDG_CONFIG_HOME = tmpCfg;

    const mockAudio: AudioBackend = {
      name: "pipewire",
      async isAvailable() { return true; },
      async listDevices() { return []; },
      startCapture(opts) {
        const timer = setInterval(() => opts.onChunk(new Uint8Array(640), 0.2), 20);
        return { async stop() { clearInterval(timer); }, abort() { clearInterval(timer); } };
      },
    };
    const mockInput: InputBackend = {
      getStatus: () => ({ connected: false, grabbedNames: [], deniedNames: [] }),
      start() {}, stop() {}, updateBinding() {}, setGrabEscape() {}, rescan() {},
      async typeText() { return { injected: true, method: "uinput" }; },
    };

    let run = 0;
    const mockStt: SttProvider = {
      id: "mock-ws-slim",
      async transcribeStream(opts) {
        run++;
        if (run === 1) {
          opts.onPartial?.("hello");
          await Bun.sleep(15);
          opts.onPartial?.("hello world");
          await Bun.sleep(15);
          opts.onCommittedSegment?.("Hello world.");
          return { text: "Hello world.", segments: ["Hello world."], connectMs: 5, flushToCommitMs: 5, bytesTransmitted: 640, chunksSent: 1 };
        }
        opts.onPartial?.("Speaker 1: hi");
        await Bun.sleep(15);
        opts.onCommittedSegment?.("Speaker 1: Hi.");
        opts.onTranscriptUpdate?.("Speaker 1: Hi.");
        await Bun.sleep(15);
        opts.onPartial?.(" there");
        await Bun.sleep(15);
        opts.onTranscriptUpdate?.("Alex: Hi.");
        return { text: "Alex: Hi.", segments: ["Speaker 1: Hi."], connectMs: 5, flushToCommitMs: 5, bytesTransmitted: 640, chunksSent: 1 };
      },
    };

    const controller = new OpenScribeController({
      config: { ...DEFAULT_CONFIG, audio: { ...DEFAULT_CONFIG.audio, trailingTailMs: 0 } },
      audioBackend: mockAudio,
      sttProvider: mockStt,
      secretStore: new SecretStore({ env: { ELEVENLABS_API_KEY: "xi_test_key" }, dotfilePath: joinPath(tmpCfg, "secrets.json") }),
      inputBackend: mockInput,
    });
    await controller.init();

    const api = await startApiServer({ controller, port: 0, writeRuntimeFile: false });
    const uiMsgs: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const osdMsgs: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const uiWs = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${api.token}`);
    const osdWs = new WebSocket(`ws://127.0.0.1:${api.port}/ws?token=${api.token}&role=osd`);
    uiWs.onmessage = (ev) => uiMsgs.push(JSON.parse(String(ev.data)) as { type: string; data?: Record<string, unknown> });
    osdWs.onmessage = (ev) => osdMsgs.push(JSON.parse(String(ev.data)) as { type: string; data?: Record<string, unknown> });

    try {
      await Promise.all([
        new Promise((r) => (uiWs.onopen = r)),
        new Promise((r) => (osdWs.onopen = r)),
      ]);
      await Bun.sleep(20);
      expect(uiMsgs[0]?.type).toBe("state");
      expect(uiMsgs[0]?.data?.lastTranscript).toBe("");
      expect(osdMsgs[0]?.type).toBe("state");
      expect("lastTranscript" in (osdMsgs[0]?.data ?? {})).toBe(false);

      // Run 1 (Everyone mode): partials & commits omit lastTranscript
      const beforeRun1 = uiMsgs.length;
      controller.dispatch({ type: "trigger_down", ts: 1000 });
      await Bun.sleep(70);
      controller.dispatch({ type: "trigger_up", ts: 1600 });
      await Bun.sleep(40);

      const everyoneStates = uiMsgs.slice(beforeRun1).filter((m) => m.type === "state");
      expect(everyoneStates.some((m) => m.data?.interimText === "hello world")).toBe(true);
      expect(everyoneStates.every((m) => !("lastTranscript" in (m.data ?? {})))).toBe(true);

      // Switching Everyone -> Everyone + Names syncs existing lastTranscript once
      const beforeSwitch = uiMsgs.length;
      await controller.updateDictationOptions({ speakerMode: "everyone_with_names" });
      await Bun.sleep(30);
      const switchStates = uiMsgs.slice(beforeSwitch).filter((m) => m.type === "state");
      expect(switchStates.some((m) => m.data?.lastTranscript === "Hello world.")).toBe(true);

      // Run 2 (Everyone + Names): interim partials still omit lastTranscript, commits/renames include it
      const beforeNamed = uiMsgs.length;
      controller.dispatch({ type: "trigger_down", ts: 2000 });
      await Bun.sleep(90);
      controller.dispatch({ type: "trigger_up", ts: 2600 });
      await Bun.sleep(40);

      const namedStates = uiMsgs.slice(beforeNamed).filter((m) => m.type === "state");
      const namedPartial = namedStates.find((m) => m.data?.interimText === " there");
      expect(namedPartial).toBeDefined();
      expect("lastTranscript" in (namedPartial?.data ?? {})).toBe(false);
      expect(namedStates.some((m) => m.data?.lastTranscript === "Hello world.\nAlex: Hi.")).toBe(true);

      // Clear broadcasts empty lastTranscript so Everyone + Names UI clears
      const beforeClear = uiMsgs.length;
      controller.clearTranscript();
      await Bun.sleep(25);
      const clearStates = uiMsgs.slice(beforeClear).filter((m) => m.type === "state");
      expect(clearStates.some((m) => m.data?.lastTranscript === "")).toBe(true);

      // OSD never receives lastTranscript, rms, or log frames
      expect(osdMsgs.length).toBeGreaterThan(0);
      expect(osdMsgs.every((m) => m.type === "state")).toBe(true);
      expect(osdMsgs.every((m) => !("lastTranscript" in (m.data ?? {})))).toBe(true);
    } finally {
      uiWs.close();
      osdWs.close();
      controller.shutdown();
      await api.stop();
      if (prevXdg === undefined) delete Bun.env.XDG_CONFIG_HOME;
      else Bun.env.XDG_CONFIG_HOME = prevXdg;
      await $`rm -rf ${tmpCfg}`.nothrow().quiet();
    }
  });
});
