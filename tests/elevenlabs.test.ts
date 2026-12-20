import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, mergeConfig } from "../src/core/config.ts";
import {
  DiarizedTranscriptState,
  ElevenLabsScribeProvider,
  extractSpeakerRuns,
  extractSpeakerText,
  findFirstSpeakerId,
  formatSpeakerLabel,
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
          speakerMode: "everyone",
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
      expect(partials).toContain("this is");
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

  test("Only me mode enables diarize=true, tracks speakers_merged, and emits only the first speaker", async () => {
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
          speakerMode: "only_me",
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
      expect(observedQuery?.get("infer_speaker_names")).toBeNull();
      expect(observedQuery?.get("language_code")).toBe("en");
      expect(flushed).toEqual(["First speaker", "keeps talking."]);
      expect(res.text).toBe("First speaker keeps talking.");
    } finally {
      mockServer.stop(true);
    }
  });

  test("DiarizedTranscriptState handles speaker changes, chained merges, speaker_names rewrites, and live partials", () => {
    expect(formatSpeakerLabel("speaker_0", {})).toBe("Speaker 1");
    expect(formatSpeakerLabel("speaker_0", { speaker_0: "Dana Kim" })).toBe("Dana Kim");
    expect(formatSpeakerLabel(null, {})).toBe("Speaker");

    const runs = extractSpeakerRuns([
      { text: "(laughter)", type: "audio_event", speaker_id: "speaker_0" },
      { text: "Hi", type: "word", speaker_id: "speaker_0" },
      { text: " ", type: "spacing", speaker_id: "speaker_0" },
      { text: "Bob.", type: "word", speaker_id: "speaker_0" },
      { text: " ", type: "spacing", speaker_id: "speaker_1" },
      { text: "Hey", type: "word", speaker_id: "speaker_1" },
      { text: " ", type: "spacing", speaker_id: "speaker_1" },
      { text: "Dana!", type: "word", speaker_id: "speaker_1" },
    ]);
    expect(runs).toEqual([
      { speakerId: "speaker_0", text: "Hi Bob." },
      { speakerId: "speaker_1", text: "Hey Dana!" },
    ]);

    const state = new DiarizedTranscriptState();
    const c1 = state.addCommitted([
      { text: "Hi,", type: "word", speaker_id: "speaker_0" },
      { text: " ", type: "spacing", speaker_id: "speaker_0" },
      { text: "I'm", type: "word", speaker_id: "speaker_0" },
      { text: " ", type: "spacing", speaker_id: "speaker_0" },
      { text: "Dana.", type: "word", speaker_id: "speaker_0" },
    ]);
    expect(c1.delta).toBe("Speaker 1: Hi, I'm Dana.");
    expect(c1.fullText).toBe("Speaker 1: Hi, I'm Dana.");

    // Same speaker continuing partial stays inline without duplicating prefix
    const pSame = state.setPartial([
      { text: "Welcome", type: "word", speaker_id: "speaker_0" },
      { text: " ", type: "spacing", speaker_id: "speaker_0" },
      { text: "back", type: "word", speaker_id: null },
    ]);
    expect(pSame).toBe(" Welcome back");

    // Different speaker partial starts on a new prefixed line
    const pDiff = state.setPartial([{ text: "Thanks!", type: "word", speaker_id: "speaker_2" }]);
    expect(pDiff).toBe("\nSpeaker 3: Thanks!");

    // Commit speaker_2, then speaker_1 (mis-clustered speaker_0), then chained merge speaker_1 -> speaker_0
    const c2 = state.addCommitted([{ text: "Let's", type: "word", speaker_id: "speaker_1" }]);
    expect(c2.delta).toBe("\nSpeaker 2: Let's");
    const m1 = state.mergeSpeaker("speaker_1", "speaker_0");
    expect(m1.changed).toBe(true);
    // Adjacent runs from speaker_0 collapse seamlessly into one turn!
    expect(m1.fullText).toBe("Speaker 1: Hi, I'm Dana. Let's");

    const c3 = state.addCommitted([{ text: "begin.", type: "word", speaker_id: "speaker_0" }]);
    expect(c3.delta).toBe(" begin.");

    const c4 = state.addCommitted([{ text: "Sounds good.", type: "word", speaker_id: "speaker_2" }]);
    expect(c4.delta).toBe("\nSpeaker 3: Sounds good.");

    // Retroactive inferred speaker names rewrite earlier lines cleanly
    const renamed = state.setSpeakerNames({ speaker_0: "Dana Kim", speaker_2: "Alex" });
    expect(renamed.fullText).toBe("Dana Kim: Hi, I'm Dana. Let's begin.\nAlex: Sounds good.");

    // Legacy config migration & normalization checks
    const migrated = mergeConfig(DEFAULT_CONFIG, {
      elevenlabs: {
        speakerLock: true,
        language: "en, zh",
      } as unknown as typeof DEFAULT_CONFIG.elevenlabs,
    });
    expect(migrated.elevenlabs.speakerMode).toBe("only_me");
    expect(migrated.elevenlabs.language).toBe("en");
    expect(migrated.elevenlabs.secondaryLanguage).toBe("zh");

    // Duplicate secondary language matching primary is stripped; Auto-detect clears secondary
    const deduped = mergeConfig(DEFAULT_CONFIG, {
      elevenlabs: { ...DEFAULT_CONFIG.elevenlabs, language: "es", secondaryLanguage: "es" },
    });
    expect(deduped.elevenlabs.secondaryLanguage).toBe("");
    const autoCleared = mergeConfig(DEFAULT_CONFIG, {
      elevenlabs: { ...DEFAULT_CONFIG.elevenlabs, language: "", secondaryLanguage: "fr" },
    });
    expect(autoCleared.elevenlabs.secondaryLanguage).toBe("");
  });

  test("sends secondary_languages and multilang_mode=true on scribe_v3_live (and omits multilang_mode on older models)", async () => {
    const queries: URLSearchParams[] = [];
    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        queries.push(new URL(req.url).searchParams);
        return srv.upgrade(req) ? undefined : new Response("err", { status: 400 });
      },
      websocket: {
        open(ws) { ws.send(JSON.stringify({ message_type: "session_started" })); },
        message(ws, raw) {
          if ((JSON.parse(String(raw)) as { commit: boolean }).commit) {
            ws.send(JSON.stringify({ message_type: "committed_transcript", text: "Hello 世界" }));
          }
        },
      },
    });

    try {
      for (const modelId of ["scribe_v3_live", "scribe_v2_realtime"]) {
        const push = createPushStream();
        const provider = new ElevenLabsScribeProvider(
          {
            ...DEFAULT_CONFIG.elevenlabs,
            modelId,
            language: "en",
            secondaryLanguage: "zh",
            multilangMode: true,
            speakerMode: "everyone",
          },
          { wsBaseUrlOverride: `ws://127.0.0.1:${mockServer.port}/realtime` },
        );
        push.push(new Uint8Array([1, 2, 3, 4]));
        push.close();
        await provider.transcribeStream({
          apiKey: "xi_test_key",
          audioStream: push.stream,
          sampleRate: 16000,
          commitStrategy: "manual",
        });
      }

      expect(queries[0]?.get("language_code")).toBe("en");
      expect(queries[0]?.getAll("secondary_languages")).toEqual(["zh"]);
      expect(queries[0]?.get("multilang_mode")).toBe("true");
      expect(queries[1]?.get("multilang_mode")).toBeNull();
    } finally {
      mockServer.stop(true);
    }
  });

  test("Everyone + Names enables diarize=true & infer_speaker_names=true, prefixes speaker switches, and rewrites retroactively", async () => {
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
          ws.send(JSON.stringify({ message_type: "session_started", session_id: "sess_named" }));
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { commit: boolean };
          frameCount++;
          if (frameCount === 1) {
            ws.send(JSON.stringify({
              message_type: "partial_transcript",
              text: "Hi I'm Dana",
              words: [
                { text: "Hi", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_0" },
                { text: "I'm", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_0" },
                { text: "Dana", type: "word", speaker_id: "speaker_0" },
              ],
            }));
            ws.send(JSON.stringify({ message_type: "committed_transcript", segment_index: 0, text: "Hi I'm Dana." }));
            ws.send(JSON.stringify({
              message_type: "diarized_transcript",
              segment_index: 0,
              text: "Hi I'm Dana.",
              words: [
                { text: "Hi", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_0" },
                { text: "I'm", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_0" },
                { text: "Dana.", type: "word", speaker_id: "speaker_0" },
              ],
            }));
            ws.send(JSON.stringify({
              message_type: "speaker_names",
              speaker_names: { speaker_0: "Dana" },
            }));
          } else if (msg.commit) {
            ws.send(JSON.stringify({ message_type: "committed_transcript", segment_index: 1, text: "Nice to meet you. Hey Dana, I'm Alex." }));
            ws.send(JSON.stringify({
              message_type: "diarized_transcript",
              segment_index: 1,
              text: "Nice to meet you. Hey Dana, I'm Alex.",
              words: [
                { text: "Nice", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_0" },
                { text: "to", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_0" },
                { text: "meet", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_0" },
                { text: "you.", type: "word", speaker_id: "speaker_0" },
                { text: " ", type: "spacing", speaker_id: "speaker_1" },
                { text: "Hey", type: "word", speaker_id: "speaker_1" },
                { text: " ", type: "spacing", speaker_id: "speaker_1" },
                { text: "Dana,", type: "word", speaker_id: "speaker_1" },
                { text: " ", type: "spacing", speaker_id: "speaker_1" },
                { text: "I'm", type: "word", speaker_id: "speaker_1" },
                { text: " ", type: "spacing", speaker_id: "speaker_1" },
                { text: "Alex.", type: "word", speaker_id: "speaker_1" },
              ],
            }));
          }
        },
      },
    });

    try {
      const push = createPushStream();
      const deltas: string[] = [];
      const rewrites: string[] = [];
      const provider = new ElevenLabsScribeProvider(
        {
          ...DEFAULT_CONFIG.elevenlabs,
          language: "en",
          speakerMode: "everyone_with_names",
        },
        { wsBaseUrlOverride: `ws://127.0.0.1:${mockServer.port}/v1/speech-to-text/realtime` },
      );

      const promise = provider.transcribeStream({
        apiKey: "xi_test_key",
        audioStream: push.stream,
        sampleRate: 16000,
        commitStrategy: "turn_prediction",
        onCommittedSegment: (delta) => deltas.push(delta),
        onTranscriptUpdate: (full) => rewrites.push(full),
      });

      push.push(new Uint8Array([1, 2]));
      push.push(new Uint8Array([3, 4]));
      await Bun.sleep(30);
      push.close();

      const res = await promise;
      expect(observedQuery?.get("diarize")).toBe("true");
      expect(observedQuery?.get("infer_speaker_names")).toBe("true");
      expect(deltas).toEqual([
        "Speaker 1: Hi I'm Dana.",
        " Nice to meet you.\nSpeaker 2: Hey Dana, I'm Alex.",
      ]);
      // Transcript rewrote retroactively from Speaker 1 -> Dana when speaker_names arrived!
      expect(rewrites).toContain("Speaker 1: Hi I'm Dana.");
      expect(rewrites).toContain("Dana: Hi I'm Dana.");
      expect(res.text).toBe("Dana: Hi I'm Dana. Nice to meet you.\nSpeaker 2: Hey Dana, I'm Alex.");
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
