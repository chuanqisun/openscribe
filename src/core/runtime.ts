import { $ } from "bun";
import { joinPath, runCommand } from "./paths.ts";

declare const __OPENSCRIBE_VERSION__: string | undefined;

export interface EmbeddedAsset {
  relPath: string;
  embeddedPath: string;
  executable?: boolean;
}

const SOURCE_ROOT = joinPath(import.meta.dir, "..", "..");
let embeddedAssets: EmbeddedAsset[] | null = null;
let runtimeReadyPromise: Promise<string> | null = null;

/** Registers embedded assets (called only from src/release-entry.ts in compiled builds). */
export function registerEmbeddedAssets(assets: EmbeddedAsset[]): void {
  embeddedAssets = assets;
  runtimeReadyPromise = null;
}

export function isCompiledBinary(): boolean {
  return embeddedAssets !== null;
}

export function getEmbeddedVersion(): string | null {
  try {
    return typeof __OPENSCRIBE_VERSION__ === "string" && __OPENSCRIBE_VERSION__.trim()
      ? __OPENSCRIBE_VERSION__.trim()
      : null;
  } catch {
    return null;
  }
}

export function getDataHome(homeDir?: string): string {
  if (!homeDir && Bun.env.XDG_DATA_HOME?.trim()) return Bun.env.XDG_DATA_HOME.trim();
  return joinPath(homeDir ?? Bun.env.HOME ?? "/tmp", ".local", "share");
}

/**
 * Returns the directory containing `dist/openscribe-inputd`, `shell/`, `assets/icons/`, and `scripts/`.
 * - In dev/source mode: the repository root.
 * - In compiled single-executable mode: a single fixed runtime folder (`~/.local/share/openscribe/runtime`)
 *   updated in place whenever the binary version changes (never accumulates old version directories).
 */
export function getAppRoot(homeDir?: string): string {
  if (!isCompiledBinary()) return SOURCE_ROOT;
  return joinPath(getDataHome(homeDir), "openscribe", "runtime");
}

/**
 * Materializes embedded sidecar helpers into `getAppRoot()` when running as a compiled
 * single executable. Overwrites files in place so GNOME OSD symlinks stay valid across
 * updates and zero old versions accumulate on disk.
 */
export async function ensureRuntimeAssets(homeDir?: string): Promise<string> {
  const root = getAppRoot(homeDir);
  if (!embeddedAssets) return root;

  if (!homeDir && runtimeReadyPromise) return runtimeReadyPromise;

  const task = (async () => {
    const assets = embeddedAssets!;
    const stamp = getEmbeddedVersion() ?? "compiled";
    const stampPath = joinPath(root, ".version");
    const inputdPath = joinPath(root, "dist", "openscribe-inputd");

    const currentStamp = await Bun.file(stampPath).text().then((s) => s.trim(), () => "");
    if (currentStamp === stamp && (await Bun.file(inputdPath).exists())) {
      return root;
    }

    const execPaths: string[] = [];
    for (const asset of assets) {
      const target = joinPath(root, asset.relPath);
      const bytes = await Bun.file(asset.embeddedPath).arrayBuffer();
      await Bun.write(target, bytes, {
        createPath: true,
        mode: asset.executable ? 0o755 : 0o644,
      });
      if (asset.executable) execPaths.push(target);
    }

    if (execPaths.length > 0) {
      await $`chmod 755 ${execPaths}`.nothrow().quiet();
    }

    // Write stamp last so an interrupted extraction self-heals on next start.
    await Bun.write(stampPath, stamp + "\n", { createPath: true });
    return root;
  })();

  if (!homeDir) runtimeReadyPromise = task;
  return task;
}

/**
 * Registers desktop entry, hicolor SVG icon, `openscribe-ctl` shim, and optional autostart.
 * Works identically for standalone compiled binaries and source installs.
 */
export async function installDesktopIntegration(options?: {
  autostart?: boolean;
  homeDir?: string;
  configHome?: string;
  binPath?: string;
}): Promise<{ binPath: string; runtimeRoot: string }> {
  const homeDir = options?.homeDir ?? Bun.env.HOME ?? "/tmp";
  const dataHome = options?.homeDir
    ? joinPath(homeDir, ".local", "share")
    : getDataHome(homeDir);
  const configHome = options?.configHome ?? (Bun.env.XDG_CONFIG_HOME?.trim() || joinPath(homeDir, ".config"));
  const binDir = joinPath(homeDir, ".local", "bin");
  const appsDir = joinPath(dataHome, "applications");
  const iconsDir = joinPath(dataHome, "icons", "hicolor", "scalable", "apps");

  const runtimeRoot = await ensureRuntimeAssets(options?.homeDir);
  const defaultBin = joinPath(binDir, "openscribe");
  const binPath =
    options?.binPath ??
    ((await Bun.file(defaultBin).exists()) ? defaultBin : process.execPath);

  // Thin `openscribe-ctl` shim delegating to `openscribe ctl` (zero duplicate binary).
  const ctlShim = joinPath(binDir, "openscribe-ctl");
  await Bun.write(
    ctlShim,
    `#!/usr/bin/env bash\nset -euo pipefail\nexec "${binPath}" ctl "$@"\n`,
    { createPath: true, mode: 0o755 },
  );
  await $`chmod 755 ${ctlShim}`.nothrow().quiet();

  // Install scalable SVG logo into FreeDesktop hicolor icon theme.
  const iconSrc = joinPath(runtimeRoot, "assets", "icons", "openscribe.svg");
  const iconDst = joinPath(iconsDir, "openscribe.svg");
  await Bun.write(iconDst, await Bun.file(iconSrc).arrayBuffer(), { createPath: true });

  // Write FreeDesktop-validated .desktop launcher.
  const desktopEntry = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=OpenScribe",
    "GenericName=Speech-to-Text Dictation",
    "Comment=Push-to-Talk & Hands-Free speech-to-text dictation for Linux Wayland",
    "Keywords=dictation;speech;voice;stt;microphone;transcription;scribe;",
    `Exec=${binPath} --open-ui`,
    "Icon=openscribe",
    "Terminal=false",
    "Categories=Utility;",
    "StartupNotify=true",
    "SingleMainWindow=true",
    "StartupWMClass=dev.openscribe.MiniUI",
    "",
  ].join("\n");
  await Bun.write(joinPath(appsDir, "openscribe.desktop"), desktopEntry, { createPath: true });

  const updateDb = Bun.which("update-desktop-database");
  if (updateDb) await runCommand([updateDb, appsDir]).catch(() => {});
  const updateIcons = Bun.which("gtk-update-icon-cache");
  if (updateIcons) {
    await runCommand([updateIcons, "-f", "-t", joinPath(dataHome, "icons", "hicolor")]).catch(() => {});
  }

  if (options?.autostart) {
    const autostartPath = joinPath(configHome, "autostart", "openscribe.desktop");
    const autostartEntry = [
      "[Desktop Entry]",
      "Type=Application",
      "Name=OpenScribe",
      "Comment=Speech-to-text dictation daemon",
      `Exec=${binPath}`,
      "Icon=openscribe",
      "Terminal=false",
      "X-GNOME-Autostart-enabled=true",
      "",
    ].join("\n");
    await Bun.write(autostartPath, autostartEntry, { createPath: true });
  }

  return { binPath, runtimeRoot };
}
