import { describe, expect, test } from "bun:test";
import { computePcm16Rms, PcmChunker } from "../src/audio/backend.ts";
import { parsePipeWireDump, PipeWireAudioBackend } from "../src/audio/pipewire.ts";

describe("Audio utilities & PipeWire backend", () => {
  test("PcmChunker splits fixed frames and flushes trailing bytes cleanly", () => {
    const chunker = new PcmChunker(16000, 10); // 320 bytes per chunk
    const emitted: Uint8Array[] = [];

    chunker.push(new Uint8Array(500), (c) => emitted.push(c));
    expect(emitted.length).toBe(1);
    expect(emitted[0]!.byteLength).toBe(320);

    chunker.push(new Uint8Array(200), (c) => emitted.push(c));
    expect(emitted.length).toBe(2);
    expect(emitted[1]!.byteLength).toBe(320);

    chunker.flush((c) => emitted.push(c));
    expect(emitted.length).toBe(3);
    expect(emitted[2]!.byteLength).toBe(60); // 500 + 200 - 640 = 60
  });

  test("computePcm16Rms distinguishes silence from audio signal", () => {
    const silence = new Uint8Array(640);
    expect(computePcm16Rms(silence)).toBe(0);

    const tone = new Uint8Array(640);
    const view = new DataView(tone.buffer);
    for (let i = 0; i < 320; i++) {
      view.setInt16(i * 2, Math.round(Math.sin(i / 5) * 12000), true);
    }
    const rms = computePcm16Rms(tone);
    expect(rms).toBeGreaterThan(0.4);
    expect(rms).toBeLessThanOrEqual(1);
  });

  test("parsePipeWireDump excludes .monitor sources and identifies default mic", () => {
    const sampleDump = JSON.stringify([
      {
        id: 1,
        type: "PipeWire:Interface:Metadata",
        props: { "metadata.name": "default" },
        metadata: [{ key: "default.audio.source", value: { name: "alsa_input.usb-mic" } }],
      },
      {
        id: 2,
        type: "PipeWire:Interface:Node",
        info: {
          state: "idle",
          props: {
            "media.class": "Audio/Source",
            "node.name": "alsa_input.usb-mic",
            "node.description": "USB Condenser Mic",
          },
        },
      },
      {
        id: 3,
        type: "PipeWire:Interface:Node",
        info: {
          state: "suspended",
          props: {
            "media.class": "Audio/Source",
            "node.name": "alsa_output.speaker.monitor",
            "node.description": "Monitor of Speaker",
          },
        },
      },
    ]);

    const devices = parsePipeWireDump(sampleDump);
    expect(devices.length).toBe(1);
    expect(devices[0]).toMatchObject({
      id: "alsa_input.usb-mic",
      label: "USB Condenser Mic",
      isDefault: true,
      backend: "pipewire",
    });
  });

  test("live PipeWire enumeration & 150ms raw capture smoke test", async () => {
    const pw = new PipeWireAudioBackend();
    if (!(await pw.isAvailable())) return;

    const devices = await pw.listDevices();
    expect(devices.length).toBeGreaterThan(0);
    expect(devices.every((d) => !d.id.endsWith(".monitor"))).toBe(true);

    let totalBytes = 0;
    const chunks: number[] = [];
    const session = pw.startCapture({
      deviceId: "default",
      sampleRate: 16000,
      chunkMs: 50,
      onChunk: (pcm) => {
        totalBytes += pcm.byteLength;
        chunks.push(pcm.byteLength);
      },
    });

    const deadline = Date.now() + 1500;
    while (totalBytes < 2000 && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    await session.stop();

    // Expect meaningful S16_LE PCM bytes captured even after USB mic cold wake-up
    expect(totalBytes).toBeGreaterThanOrEqual(2000);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });
});
