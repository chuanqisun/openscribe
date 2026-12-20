import { $ } from "bun";

const utf8Decoder = new TextDecoder();

/** Pure POSIX path join (Linux-only app; avoids node:path). */
export function joinPath(...parts: string[]): string {
  const filtered = parts.filter((p) => p.length > 0);
  if (filtered.length === 0) return ".";
  return normalizePosixPath(filtered.join("/"));
}

/** Pure POSIX dirname (Linux-only). */
export function dirnamePath(p: string): string {
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return ".";
  return idx === 0 ? "/" : clean.slice(0, idx);
}

/** Pure POSIX path normalization resolving `.` and `..`. */
export function normalizePosixPath(p: string): string {
  const isAbs = p.startsWith("/");
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!isAbs) out.push("..");
    } else {
      out.push(seg);
    }
  }
  const body = out.join("/");
  return isAbs ? `/${body}` : body || ".";
}

/** Checks whether a file or directory exists using native stat (no subshell). */
export async function pathExists(p: string): Promise<boolean> {
  return Bun.file(p).stat().then(() => true, () => false);
}

/** Writes a user-private file (0600) inside a 0700 parent directory using pure Bun APIs. */
export async function writePrivateFile(filePath: string, content: string): Promise<void> {
  const dir = dirnamePath(filePath);
  await Bun.write(filePath, content, { createPath: true, mode: 0o600 });
  await $`chmod 700 ${dir} && chmod 600 ${filePath}`.nothrow().quiet();
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
}

/** Spawns a subprocess and collects stdout, stderr, and exit code. */
export async function runCommand(cmd: string[]): Promise<CommandResult> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code };
}

/** Creates a stateful UTF-8 NDJSON line framer for sockets and child-process streams. */
export function createLineParser(onLine: (line: string) => void): {
  push(chunk: Uint8Array): void;
  reset(): void;
} {
  let buf = "";
  return {
    push(chunk) {
      buf += utf8Decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) onLine(line);
      }
    },
    reset() {
      buf = "";
    },
  };
}

/** Consumes a child-process UTF-8 stdout stream line-by-line until EOF. */
export function readStreamLines(
  stream: ReadableStream<Uint8Array> | number | undefined,
  onLine: (line: string) => void,
): void {
  if (!stream || typeof stream === "number") return;
  const parser = createLineParser(onLine);
  void (async () => {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) parser.push(value);
      }
    } catch {}
  })();
}
