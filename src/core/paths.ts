import { $ } from "bun";

/** Pure POSIX path join (Linux-only app; avoids node:path). */
export function joinPath(...parts: string[]): string {
  const filtered = parts.filter((p) => p.length > 0);
  if (filtered.length === 0) return ".";
  const joined = filtered.join("/");
  return normalizePosixPath(joined);
}

/** Pure POSIX dirname (Linux-only). */
export function dirnamePath(p: string): string {
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return ".";
  if (idx === 0) return "/";
  return clean.slice(0, idx);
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

/** Checks whether a file, directory, or symlink exists (including broken symlinks). */
export async function pathExists(p: string): Promise<boolean> {
  if (await Bun.file(p).exists()) return true;
  const res = await $`test -e ${p} -o -L ${p}`.nothrow().quiet();
  return res.exitCode === 0;
}

/** Writes a user-private file (0600) inside a 0700 parent directory using pure Bun APIs. */
export async function writePrivateFile(filePath: string, content: string): Promise<void> {
  const dir = dirnamePath(filePath);
  await Bun.write(filePath, content, { createPath: true, mode: 0o600 });
  await $`chmod 700 ${dir} && chmod 600 ${filePath}`.nothrow().quiet();
}
