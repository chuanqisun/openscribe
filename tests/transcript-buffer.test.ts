import { describe, expect, test } from "bun:test";
import { TranscriptBuffer } from "../src/ui/transcript-buffer.ts";

describe("TranscriptBuffer (live editing + gray unsettled range tracking)", () => {
  test("tracks unsettled interim range and preserves user edits before it", () => {
    const buf = new TranscriptBuffer();
    buf.reset("Hello world.");
    buf.anchorAt(buf.text.length);

    // Unsettled speech streams at end
    buf.setUnsettled("testing live");
    expect(buf.text).toBe("Hello world. testing live");
    expect(buf.hasUnsettled).toBe(true);
    expect(buf.getParts()).toEqual({
      before: "Hello world.",
      unsettled: " testing live",
      after: "",
    });

    // User edits settled text "Hello" -> "Hi" while unsettled text is still streaming!
    buf.applyUserEdit("Hi world. testing live", 2);
    expect(buf.getParts()).toEqual({
      before: "Hi world.",
      unsettled: " testing live",
      after: "",
    });

    // Unsettled updates again while user cursor is at index 2 (after "Hi"):
    // cursor must stay at 2, and user's edit must stay intact!
    const selAfterPartial = buf.setUnsettled("testing live editing", { start: 2, end: 2 });
    expect(selAfterPartial).toEqual({ start: 2, end: 2 });
    expect(buf.text).toBe("Hi world. testing live editing");
    expect(buf.getParts().unsettled).toBe(" testing live editing");

    // Segment commits -> unsettled promotes to white settled text, cursor still at 2!
    const selAfterCommit = buf.commitSegment("Testing live editing.", { start: 2, end: 2 });
    expect(selAfterCommit).toEqual({ start: 2, end: 2 });
    expect(buf.text).toBe("Hi world. Testing live editing.");
    expect(buf.hasUnsettled).toBe(false);
  });

  test("supports dictating in the middle of existing text while preserving suffix", () => {
    const buf = new TranscriptBuffer();
    buf.reset("Start. End.");
    buf.anchorAt(6); // right after "Start."

    buf.setUnsettled("middle words");
    expect(buf.getParts()).toEqual({
      before: "Start.",
      unsettled: " middle words",
      after: " End.",
    });

    buf.commitSegment("Middle words.");
    expect(buf.text).toBe("Start. Middle words. End.");
    expect(buf.hasUnsettled).toBe(false);
  });

  test("blocks accidental edits overlapping the gray unsettled range while allowing settled edits", () => {
    const buf = new TranscriptBuffer();
    buf.reset("Done.");
    buf.anchorAt(5);
    buf.setUnsettled("in progress");
    // "Done." (0..5), " in progress" (5..17)

    // Allowed: editing strictly in settled prefix
    expect(buf.isEditBlocked(2, 2, "insertText")).toBe(false);
    expect(buf.isEditBlocked(5, 5, "insertText")).toBe(false);
    expect(buf.isEditBlocked(5, 5, "deleteContentBackward")).toBe(false);

    // Blocked: typing or deleting inside or overlapping gray unsettled text
    expect(buf.isEditBlocked(8, 8, "insertText")).toBe(true);
    expect(buf.isEditBlocked(3, 9, "deleteContentBackward")).toBe(true);
    expect(buf.isEditBlocked(5, 5, "deleteContentForward")).toBe(true);
    expect(buf.isEditBlocked(17, 17, "deleteContentBackward")).toBe(true);

    // Allowed: typing immediately after unsettled text
    expect(buf.isEditBlocked(17, 17, "insertText")).toBe(false);
  });

  test("clears leftover unsettled text cleanly when session ends without final commit", () => {
    const buf = new TranscriptBuffer();
    buf.reset("Keep this.");
    buf.anchorAt(10);
    buf.setUnsettled("discarded fragment");
    expect(buf.text).toBe("Keep this. discarded fragment");

    buf.clearUnsettled();
    expect(buf.text).toBe("Keep this.");
    expect(buf.hasUnsettled).toBe(false);
  });
});
