import { describe, expect, test } from "bun:test";
import { latestWords } from "../src/core/format.ts";

describe("latestWords sliding window", () => {
  test("returns empty string for empty or whitespace text", () => {
    expect(latestWords("")).toBe("");
    expect(latestWords("   \t\n ")).toBe("");
  });

  test("returns up to 3 words verbatim and slides cleanly beyond 3 words", () => {
    expect(latestWords("hello")).toBe("hello");
    expect(latestWords("hello world")).toBe("hello world");
    expect(latestWords("one two three")).toBe("one two three");
    expect(latestWords("one two three four five")).toBe("three four five");
    expect(latestWords("  multiple   spaces   between   words   here  ")).toBe("between words here");
  });
});
