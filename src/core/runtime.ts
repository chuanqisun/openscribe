import { $ } from "bun";
import { joinPath, runCommand } from "./paths.ts";
import { SetupManager } from "./setup.ts";

declare const __OPENSCRIBE_VERSION__: string | undefined;

export interface EmbeddedAsset {
  relPath: string;
  embeddedPath: string;
  executable?: boolean;
}

const SOURCE_ROOT = joinPath(import.meta.dir, "..", "..");
export const GNOME_EXT_UUID = "openscribe-osd@openscribe.dev";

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

export function getConfigHome(homeDir?: string, configHomeOverride?: string): string {
  if (configHomeOverride?.trim()) return configHomeOverride.trim();
  if (!homeDir && Bun.env.XDG_CONFIG_HOME?.trim()) return Bun.env.XDG_CONFIG_HOME.trim();
  return joinPath(homeDir ?? Bun.env.HOME ?? "/tmp", ".config");
}

/**
 * Returns the directory containing `dist/openscribe-inputd`, `shell/`, `assets/icons/`, and `scripts/`.
 * - In dev/source mode: the repository root.
 * - In compiled single-executable mode: a single fixed folder (`~/.local/share/openscribe/runtime`)
 *   updated in place whenever the binary version changes (never accumulates old versions).
 */
export function getAppRoot(homeDir?: string): string {
  return isCompiledBinary() ? joinPath(getDataHome(homeDir), "openscribe", "runtime") : SOURCE_ROOT;
}

/**
 * Materializes embedded sidecar helpers into `getAppRoot()` when running as a compiled
 * single executable. Updates files in place so GNOME OSD symlinks stay valid across upgrades.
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
    if (currentStamp === stamp && (await Bun.file(inputdPath).exists())) return root;

    const execPaths: string[] = [];
    for (const asset of assets) {
      const target = joinPath(root, asset.relPath);
      await Bun.write(target, await Bun.file(asset.embeddedPath).arrayBuffer(), {
        createPath: true,
        mode: asset.executable ? 0o755 : 0o644,
      });
      if (asset.executable) execPaths.push(target);
    }

    if (execPaths.length > 0) await $`chmod 755 ${execPaths}`.nothrow().quiet();
    await Bun.write(stampPath, stamp + "\n", { createPath: true });
    return root;
  })();

  if (!homeDir) runtimeReadyPromise = task;
  return task;
}

/**
 * Registers desktop entry, hicolor SVG icon, `openscribe-ctl` shim, GNOME OSD
 * extension (zero sudo, auto-enabled or pre-enabled for next login), and optional autostart.
 */
export async function installDesktopIntegration(options?: {
  autostart?: boolean;
  installGnomeOsd?: boolean;
  homeDir?: string;
  configHome?: string;
  binPath?: string;
}): Promise<{ binPath: string; runtimeRoot: string; gnomeOsdMessage?: string }> {
  const homeDir = options?.homeDir ?? Bun.env.HOME ?? "/tmp";
  const dataHome = getDataHome(options?.homeDir);
  const configHome = getConfigHome(options?.homeDir, options?.configHome);
  const binDir = joinPath(homeDir, ".local", "bin");
  const appsDir = joinPath(dataHome, "applications");
  const iconsDir = joinPath(dataHome, "icons", "hicolor", "scalable", "apps");

  const runtimeRoot = await ensureRuntimeAssets(options?.homeDir);
  const defaultBin = joinPath(binDir, "openscribe");
  const binPath =
    options?.binPath ?? ((await Bun.file(defaultBin).exists()) ? defaultBin : process.execPath);

  const ctlShim = joinPath(binDir, "openscribe-ctl");
  await Bun.write(ctlShim, `#!/usr/bin/env bash\nset -euo pipefail\nexec "${binPath}" ctl "$@"\n`, {
    createPath: true,
    mode: 0o755,
  });
  await $`chmod 755 ${ctlShim}`.nothrow().quiet();

  const iconSrc = joinPath(runtimeRoot, "assets", "icons", "openscribe.svg");
  await Bun.write(joinPath(iconsDir, "openscribe.svg"), await Bun.file(iconSrc).arrayBuffer(), {
    createPath: true,
  });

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

  const setup = new SetupManager({ homeDir: options?.homeDir, configHome: options?.configHome });

  // Install (or refresh symlink for) GNOME Floating OSD automatically with zero sudo.
  let gnomeOsdMessage: string | undefined;
  const shouldInstallOsd = options?.installGnomeOsd ?? (await setup.isGnomeSupported());
  if (shouldInstallOsd) {
    const res = await setup.installGnomeOsd({ runtimeRoot });
    gnomeOsdMessage = res.message;
  }

  const updateDb = Bun.which("update-desktop-database");
  if (updateDb) await runCommand([updateDb, appsDir]).catch(() => {});
  const updateIcons = Bun.which("gtk-update-icon-cache");
  if (updateIcons) {
    await runCommand([updateIcons, "-f", "-t", joinPath(dataHome, "icons", "hicolor")]).catch(() => {});
  }

  if (options?.autostart) {
    await setup.setAutostart(true, binPath);
  }

  return { binPath, runtimeRoot, gnomeOsdMessage };
}
