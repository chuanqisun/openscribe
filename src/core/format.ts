/**
 * Returns a sliding window of at most `maxWords` latest whitespace-separated words
 * for compact live text previews (e.g. system tray).
 */
export function latestWords(text: string, maxWords = 3): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  return words.slice(-maxWords).join(" ");
}
