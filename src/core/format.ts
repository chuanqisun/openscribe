/**
 * Returns a sliding window of at most `maxWords` latest whitespace-separated words
 * for compact live text previews (e.g. system tray).
 */
export function latestWords(text: string, maxWords = 3): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length === 0 ? "" : words.slice(-maxWords).join(" ");
}

/** Returns true if inserting `nextText` after `prefix` should insert a separating space. */
export function needsLeadingSpace(prefix: string, nextText: string): boolean {
  return Boolean(prefix && nextText && !/\s$/.test(prefix) && !/^[,.;:!?)\]}]/.test(nextText));
}
