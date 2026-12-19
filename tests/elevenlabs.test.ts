import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import {
  ElevenLabsScribeProvider,
  extractSpeakerText,
  findFirstSpeakerId,
} from "../src/stt/elevenlabs.ts";
import { createPushStream } from "../src/stt/provider.ts";

describe("ElevenLabsScribeProvider (scribe_v3_live protocol)", () => {
  test("buffers audio pre-connection, sends xi-api-key header, flushes with 1-chunk lookbehind commit:true, and accumulates multi-segment commits", async () => {
    const receivedFrames: Array<{ audio_base_64: string; commit: boolean; sample_rate: number }> = [];
    let observedHeaderKey = null as string | null;
    let observedQuery = null as URLSearchParams | null;

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        observedHeaderKey = req.headers.get("xi-api-key");
        observedQuery = new URL(req.url).searchParams;
        if (srv.upgrade(req)) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        open(ws) {
          // Simulate realistic 80ms TLS/session handshake delay while client buffers PCM!
          setTimeout(() => {
            ws.send(JSON.stringify({ message_type: "session_started", session_id: "sess_test" }));
          }, 80);
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            message_type: string;
            audio_base_64: string;
            commit: boolean;
            sample_rate: number;
          };
          expect(msg.message_type).toBe("input_audio_chunk");
          receivedFrames.push({
            audio_base_64: msg.audio_base_64,
            commit: msg.commit,
            sample_rate: msg.sample_rate,
          });

          if (receivedFrames.length === 1) {
            ws.send(JSON.stringify({ message_type: "partial_transcript", text: "hello" }));
          } else if (receivedFrames.length === 2) {
            // Simulate an intermediate server auto-commit (e.g. >36s segment)
            ws.send(JSON.stringify({ message_type: "committed_transcript", text: "Hello world." }));
            ws.send(JSON.stringify({ message_type: "partial_transcript", text: "this is" }));
          } else if (msg.commit) {
            ws.send(
              JSON.stringify({ message_type: "committed_transcript", text: "This is OpenScribe." }),
            );
          }
        },
      },
    });

    try {
      const push = createPushStream();
      const c1 = new Uint8Array([1, 2, 3, 4]);
      const c2 = new Uint8Array([5, 6, 7, 8]);
      const c3 = new Uint8Array([9, 10, 11, 12]);

      // Push audio IMMEDIATELY at T=0ms BEFORE WebSocket connects!
      push.push(c1);
      push.push(c2);

      const partials: string[] = [];
      const provider = new ElevenLabsScribeProvider(
        {
          ...DEFAULT_CONFIG.elevenlabs,
          modelId: "scribe_v3_live",
          language: "en, es",
          noVerbatim: true,
          keyterms: ["OpenScribe", "Wayland"],
        },
        { wsBaseUrlOverride: `ws://127.0.0.1:${mockServer.port}/v1/speech-to-text/realtime` },
      );

      const transcriptionPromise = provider.transcribeStream({
        apiKey: "xi_test_secret_1234",
        audioStream: push.stream,
        sampleRate: 16000,
        commitStrategy: "manual",
        onPartial: (text) => partials.push(text),
      });

      // Push final chunk after handshake so c2 flushes first (triggering intermediate
      // auto-commit + live partial), then close stream to commit c3 with commit:true.
      await Bun.sleep(110);
      push.push(c3);
      await Bun.sleep(30);
      push.close();

      const result = await transcriptionPromise;

      expect(observedHeaderKey).toBe("xi_test_secret_1234");
      expect(observedQuery?.get("model_id")).toBe("scribe_v3_live");
      expect(observedQuery?.get("audio_format")).toBe("pcm_16000");
      expect(observedQuery?.get("commit_strategy")).toBe("manual");
      expect(observedQuery?.get("language_code")).toBe("en");
      expect(observedQuery?.getAll("secondary_languages")).toEqual(["es"]);
      expect(observedQuery?.get("no_verbatim")).toBe("true");
      expect(observedQuery?.getAll("keyterms")).toEqual(["OpenScribe", "Wayland"]);

      // All 3 chunks delivered intact in exact order; ONLY final chunk carries commit:true!
      expect(receivedFrames.length).toBe(3);
      expect(receivedFrames[0]!.commit).toBe(false);
      expect(receivedFrames[1]!.commit).toBe(false);
      expect(receivedFrames[2]!.commit).toBe(true);
      expect(Uint8Array.fromBase64(receivedFrames[0]!.audio_base_64)).toEqual(c1);
      expect(Uint8Array.fromBase64(receivedFrames[1]!.audio_base_64)).toEqual(c2);
      expect(Uint8Array.fromBase64(receivedFrames[2]!.audio_base_64)).toEqual(c3);

      // Verify interim partials and multi-segment accumulated final text
      expect(partials).toContain("hello");
      expect(partials).toContain("Hello world. this is");
      expect(result.segments).toEqual(["Hello world.", "This is OpenScribe."]);
      expect(result.text).toBe("Hello world. This is OpenScribe.");
      expect(result.bytesTransmitted).toBe(12);
      expect(result.chunksSent).toBe(3);
      expect(result.connectMs).toBeGreaterThanOrEqual(50);
    } finally {
      mockServer.stop(true);
    }
  });

  test("extractSpeakerText locks onto first speaker and filters interjections & audio events", () => {
    const words = [
      { text: "(cough)", type: "audio_event", speaker_id: "speaker_9" },
      { text: "Hello", type: "word", speaker_id: "speaker_0" },
      { text: " ", type: "spacing", speaker_id: "speaker_0" },
      { text: "background", type: "word", speaker_id: "speaker_1" },
      { text: " ", type: "spacing", speaker_id: "speaker_1" },
      { text: "noise", type: "word", speaker_id: "speaker_1" },
      { text: " ", type: "spacing", speaker_id: "speaker_1" },
      { text: "world!", type: "word", speaker_id: "speaker_0" },
    ];
    const first = findFirstSpeakerId(words);
    expect(first).toBe("speaker_0");
    expect(extractSpeakerText(words, first)).toBe("Hello world!");
    expect(extractSpeakerText([{ text: "other", type: "word", speaker_id: "speaker_1" }], first)).toBe("");
  });

  test("Speaker Lock enables diarize=true, tracks speakers_merged, and emits only the first speaker", async () => {
    let observedQuery = null as URLSearchParams | null;
    let frameCount = 0;

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        observedQuery = new URL(req.url).searchParams;
        if (srv.upgrade(req)) return undefined;
        return new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ message_type: "session_started", session_id: "sess_diar" }));
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { commit: boolean };
          frameCount++;
          if (frameCount === 1) {
            // Segment 0: speaker_1 starts speaking first (becomes locked speaker), speaker_2 interrupts!
            ws.send(
              JSON.stringify({
                message_type: "committed_transcript",
                segment_index: 0,
                text: "First speaker ignores chatter",
              }),
            );
            ws.send(
              JSON.stringify({
                message_type: "diarized_transcript",
                segment_index: 0,
                text: "First speaker ignores chatter",
                words: [
                  { text: "First", type: "word", speaker_id: "speaker_1" },
                  { text: " ", type: "spacing", speaker_id: "speaker_1" },
                  { text: "speaker", type: "word", speaker_id: "speaker_1" },
                  { text: " ", type: "spacing", speaker_id: "speaker_2" },
                  { text: "chatter", type: "word", speaker_id: "speaker_2" },
                ],
              }),
            );
            // Server merges speaker_1 -> speaker_0!
            ws.send(
              JSON.stringify({
                message_type: "speakers_merged",
                from_speaker_id: "speaker_1",
                to_speaker_id: "speaker_0",
              }),
            );
          } else if (frameCount === 2) {
            // Segment 1: ONLY background speaker_2 -> must emit NOTHING
            ws.send(
              JSON.stringify({
                message_type: "committed_transcript",
                segment_index: 1,
                text: "Background person talking",
              }),
            );
            ws.send(
              JSON.stringify({
                message_type: "diarized_transcript",
                segment_index: 1,
                text: "Background person talking",
                words: [
                  { text: "Background", type: "word", speaker_id: "speaker_2" },
                  { text: " ", type: "spacing", speaker_id: "speaker_2" },
                  { text: "talking", type: "word", speaker_id: "speaker_2" },
                ],
              }),
            );
          } else if (msg.commit) {
            // Segment 2: merged speaker_0 (originally speaker_1) finishes!
            ws.send(
              JSON.stringify({
                message_type: "committed_transcript",
                segment_index: 2,
                text: "keeps talking.",
              }),
            );
            ws.send(
              JSON.stringify({
                message_type: "diarized_transcript",
                segment_index: 2,
                text: "keeps talking.",
                words: [
                  { text: "keeps", type: "word", speaker_id: "speaker_0" },
                  { text: " ", type: "spacing", speaker_id: "speaker_0" },
                  { text: "talking.", type: "word", speaker_id: "speaker_0" },
                ],
              }),
            );
          }
        },
      },
    });

    try {
      const push = createPushStream();
      const flushed: string[] = [];
      const provider = new ElevenLabsScribeProvider(
        {
          ...DEFAULT_CONFIG.elevenlabs,
          language: "en",
          speakerLock: true,
        },
        { wsBaseUrlOverride: `ws://127.0.0.1:${mockServer.port}/v1/speech-to-text/realtime` },
      );

      const promise = provider.transcribeStream({
        apiKey: "xi_test_key",
        audioStream: push.stream,
        sampleRate: 16000,
        commitStrategy: "turn_prediction",
        onCommittedSegment: (seg) => flushed.push(seg),
      });

      push.push(new Uint8Array([1, 2]));
      push.push(new Uint8Array([3, 4]));
      await Bun.sleep(25);
      push.push(new Uint8Array([5, 6]));
      await Bun.sleep(25);
      push.close();

      const res = await promise;
      expect(observedQuery?.get("diarize")).toBe("true");
      expect(observedQuery?.get("language_code")).toBe("en");
      expect(flushed).toEqual(["First speaker", "keeps talking."]);
      expect(res.text).toBe("First speaker keeps talking.");
    } finally {
      mockServer.stop(true);
    }
  });

  test("createPushStream enforces maxBufferedBytes under async cadence and supports reader handoff", async () => {
    const push = createPushStream(1024);
    for (let i = 0; i < 6; i++) {
      push.push(new Uint8Array(512).fill(i + 1));
      await Bun.sleep(2);
    }
    expect(push.getBufferedBytes()).toBe(1024);

    // First reader drains buffered chunks, blocks on next read, then releases lock (hands-free reconnect)
    const r1 = push.stream.getReader();
    const first = await r1.read();
    const second = await r1.read();
    expect(first.value?.byteLength).toBe(512);
    expect(second.value?.byteLength).toBe(512);
    expect(push.getBufferedBytes()).toBe(0);

    const pending = r1.read();
    pending.catch(() => {});
    r1.releaseLock();

    // Second reader seamlessly receives subsequent live chunks
    const r2 = push.stream.getReader();
    const live = new Uint8Array([9, 8, 7]);
    push.push(live);
    const third = await r2.read();
    expect(third.value).toEqual(live);
    push.close();
    expect((await r2.read()).done).toBe(true);
    r2.releaseLock();
  });

  test("rejects immediately when WebSocket closes while audio stream is silent (no hang)", async () => {
    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        return srv.upgrade(req) ? undefined : new Response("err", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ message_type: "session_started" }));
          setTimeout(() => ws.close(1011, "idle_timeout"), 30);
        },
        message() {},
      },
    });

    const push = createPushStream();
    try {
      const provider = new ElevenLabsScribeProvider(DEFAULT_CONFIG.elevenlabs, {
        wsBaseUrlOverride: `ws://127.0.0.1:${mockServer.port}/realtime`,
      });
      const t0 = performance.now();
      await expect(
        provider.transcribeStream({
          apiKey: "xi_test_key",
          audioStream: push.stream,
          sampleRate: 16000,
          commitStrategy: "turn_prediction",
        }),
      ).rejects.toThrow(/WebSocket closed before commit/);
      expect(performance.now() - t0).toBeLessThan(300);
    } finally {
      push.abort();
      mockServer.stop(true);
    }
  });
});
