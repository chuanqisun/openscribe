import { $ } from "bun";
import { joinPath, pathExists, runCommand } from "./paths.ts";
import {
  GNOME_EXT_UUID,
  getAppRoot,
  getConfigHome,
  getDataHome,
  getEmbeddedVersion,
  isCompiledBinary,
} from "./runtime.ts";
import type { InputdStatus, SetupStatus } from "./types.ts";

const UDEV_RULE_PATH = "/etc/udev/rules.d/70-openscribe.rules";
const REPO_URL = "https://github.com/chuanqisun/openscribe";

let cachedVersion: string | null = null;

/** Formats `git describe --tags --long --always` compactly as `tag (sha)` or `tag+N (sha)`. */
export function formatGitDescribe(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "dev";
  const match = trimmed.match(/^(.+)-(\d+)-g([0-9a-f]+)$/);
  if (!match) return trimmed;
  const [, tag, dist, sha] = match;
  return dist === "0" ? `${tag} (${sha})` : `${tag}+${dist} (${sha})`;
}

export async function resolveAppVersion(): Promise<string> {
  if (cachedVersion !== null) return cachedVersion;
  const embedded = getEmbeddedVersion();
  if (embedded) return (cachedVersion = embedded);

  const gitBin = Bun.which("git");
  if (gitBin) {
    const res = await runCommand([gitBin, "-C", getAppRoot(), "describe", "--tags", "--long", "--always"]);
    if (res.ok && res.stdout) return (cachedVersion = formatGitDescribe(res.stdout));
  }
  return (cachedVersion = "dev");
}

/** Parses a GVariant `as` literal like `['a', 'b']` or `@as []` into string items. */
export function parseGsettingsStringList(raw: string): string[] {
  return [...raw.matchAll(/'((?:\\.|[^'\\])*)'/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
}

export function formatGsettingsStringList(items: string[]): string {
  return items.length === 0
    ? "@as []"
    : `[${items.map((s) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`).join(", ")}]`;
}

const isExtEnabled = (stdout: string) => /^\s*(Enabled:\s*Yes|State:\s*(ACTIVE|ENABLED))\s*$/mi.test(stdout);

async function setGsettingsListMember(
  key: "enabled-extensions" | "disabled-extensions",
  uuid: string,
  present: boolean,
): Promise<void> {
  const gsettings = Bun.which("gsettings");
  if (!gsettings) return;
  const cur = await runCommand([gsettings, "get", "org.gnome.shell", key]);
  if (!cur.ok) return;
  const items = parseGsettingsStringList(cur.stdout);
  if (present === items.includes(uuid)) return;
  const next = present ? [...items, uuid] : items.filter((item) => item !== uuid);
  await runCommand([gsettings, "set", "org.gnome.shell", key, formatGsettingsStringList(next)]);
}

async function tryEnableLoadedGnomeExt(gnomeExtBin: string): Promise<{ known: boolean; enabled: boolean }> {
  const info = await runCommand([gnomeExtBin, "info", GNOME_EXT_UUID]);
  if (!info.ok) return { known: false, enabled: false };
  if (isExtEnabled(info.stdout)) return { known: true, enabled: true };
  if (!(await runCommand([gnomeExtBin, "enable", GNOME_EXT_UUID])).ok) return { known: true, enabled: false };
  const recheck = await runCommand([gnomeExtBin, "info", GNOME_EXT_UUID]);
  return { known: true, enabled: recheck.ok && isExtEnabled(recheck.stdout) };
}

export class SetupManager {
  private readonly homeDir: string;
  private readonly dataHome: string;
  private readonly configHome: string;
  private readonly isolatedHome: boolean;

  constructor(options?: { homeDir?: string; configHome?: string }) {
    this.isolatedHome = Boolean(options?.homeDir);
    this.homeDir = options?.homeDir ?? Bun.env.HOME ?? "/tmp";
    this.dataHome = getDataHome(options?.homeDir);
    this.configHome = getConfigHome(options?.homeDir, options?.configHome);
  }

  getAutostartPath(): string { return joinPath(this.configHome, "autostart", "openscribe.desktop"); }
  getGnomeOsdTargetPath(): string { return joinPath(this.dataHome, "gnome-shell", "extensions", GNOME_EXT_UUID); }

  async isGnomeSupported(): Promise<boolean> {
    if (!Bun.which("gnome-extensions")) return false;
    const desktop = (Bun.env.XDG_CURRENT_DESKTOP ?? "").toUpperCase();
    return desktop.includes("GNOME") || (await pathExists(joinPath(this.dataHome, "gnome-shell")));
  }

  async isAutostartEnabled(): Promise<boolean> {
    try {
      const text = await Bun.file(this.getAutostartPath()).text();
      return !/^\s*(Hidden=true|X-GNOME-Autostart-enabled=false)\s*$/mi.test(text);
    } catch {
      return false;
    }
  }

  async setAutostart(enabled: boolean, binPathOverride?: string): Promise<{ message: string }> {
    const path = this.getAutostartPath();
    if (!enabled) {
      await Bun.file(path).delete().catch(() => {});
      return { message: "Disabled start on login." };
    }

    const rootDir = getAppRoot(this.homeDir);
    const installedBin = joinPath(this.homeDir, ".local", "bin", "openscribe");
    const execLine =
      binPathOverride ??
      ((await Bun.file(installedBin).exists())
        ? installedBin
        : isCompiledBinary()
          ? process.execPath
          : `${process.execPath} ${joinPath(rootDir, "src", "daemon.ts")}`);
    const installedIcon = joinPath(this.dataHome, "icons", "hicolor", "scalable", "apps", "openscribe.svg");
    const iconValue = (await Bun.file(installedIcon).exists())
      ? "openscribe"
      : joinPath(rootDir, "assets", "icons", "openscribe.svg");

    const entry = [
      "[Desktop Entry]", "Type=Application", "Name=OpenScribe",
      "Comment=Speech-to-text dictation daemon", `Exec=${execLine}`, `Icon=${iconValue}`,
      "Terminal=false", "X-GNOME-Autostart-enabled=true", "",
    ].join("\n");

    await Bun.write(path, entry, { createPath: true });
    return { message: "Enabled start on login." };
  }

  async getStatus(inputd: InputdStatus): Promise<SetupStatus> {
    const [ruleInstalled, gnomeSupported, extInstalled, autostartEnabled, appVersion] = await Promise.all([
      Bun.file(UDEV_RULE_PATH).exists(),
      this.isGnomeSupported(),
      pathExists(this.getGnomeOsdTargetPath()),
      this.isAutostartEnabled(),
      resolveAppVersion(),
    ]);

    const gnomeExtBin = Bun.which("gnome-extensions");
    let extEnabled = false;
    let extNeedsRelogin = false;
    if (gnomeSupported && extInstalled && gnomeExtBin && !this.isolatedHome) {
      const probe = await tryEnableLoadedGnomeExt(gnomeExtBin);
      extEnabled = probe.enabled;
      extNeedsRelogin = !probe.known;
    }

    const grabbedCount = inputd.grabbedNames.length;
    return {
      inputAccess: {
        installed: ruleInstalled,
        needsRelogin: ruleInstalled && grabbedCount === 0,
        rulePath: UDEV_RULE_PATH,
        pkexecAvailable: Bun.which("pkexec") !== null,
        grabbedCount,
        deniedCount: inputd.deniedNames.length,
        grabbedNames: [...inputd.grabbedNames],
        deniedNames: [...inputd.deniedNames],
      },
      gnomeOsd: {
        supported: gnomeSupported,
        installed: extInstalled,
        enabled: extEnabled,
        needsRelogin: extNeedsRelogin,
      },
      autostart: { enabled: autostartEnabled },
      app: { version: appVersion, repoUrl: REPO_URL },
    };
  }

  private async runPrivilegedScript(
    scriptName: string,
    onRescan?: () => void | Promise<void>,
  ): Promise<void> {
    const pkexec = Bun.which("pkexec");
    const scriptPath = joinPath(getAppRoot(), "scripts", scriptName);
    if (!pkexec) throw new Error(`pkexec not found; run ${scriptPath} in a terminal.`);
    const res = await runCommand([pkexec, scriptPath]);
    if (!res.ok) {
      if (res.code === 126 || res.code === 127) throw new Error("Authorization dismissed.");
      throw new Error(res.stderr || res.stdout || `${scriptName} failed (exit ${res.code})`);
    }
    await onRescan?.();
  }

  async installInputAccess(
    onRescan?: () => void | Promise<void>,
    getInputd?: () => InputdStatus,
  ): Promise<{ message: string }> {
    await this.runPrivilegedScript("install-input-access.sh", onRescan);

    const st = getInputd?.();
    if (!st) return { message: "Keyboard access rule installed." };
    const grabbed = st.grabbedNames.length;
    const denied = st.deniedNames.length;
    if (grabbed === 0) return { message: "Keyboard access rule installed — re-login required to activate." };
    if (denied > 0) {
      return {
        message: `Activated ${grabbed} keyboard${grabbed === 1 ? "" : "s"}; ${denied} still locked (re-login may be required).`,
      };
    }
    return { message: "All keyboards activated immediately (no relogin needed)." };
  }

  async uninstallInputAccess(onRescan?: () => void | Promise<void>): Promise<{ message: string }> {
    await this.runPrivilegedScript("uninstall-input-access.sh", onRescan);
    return { message: "Keyboard udev rule removed and default ACLs restored." };
  }

  async installGnomeOsd(options?: {
    runtimeRoot?: string;
    touchSession?: boolean;
  }): Promise<{ enabled: boolean; needsRelogin: boolean; message: string }> {
    const extDir = joinPath(this.dataHome, "gnome-shell", "extensions");
    const target = this.getGnomeOsdTargetPath();
    const srcDir = joinPath(options?.runtimeRoot ?? getAppRoot(this.homeDir), "shell", "gnome-osd");

    if ((await $`mkdir -p ${extDir} && rm -rf ${target} && ln -s ${srcDir} ${target}`.nothrow().quiet()).exitCode !== 0) {
      throw new Error(`Failed to link GNOME OSD extension at ${target}`);
    }

    if (!(options?.touchSession ?? !this.isolatedHome)) {
      return { enabled: false, needsRelogin: true, message: "GNOME Floating OSD installed (pre-enabled for next login)." };
    }

    const gnomeExtBin = Bun.which("gnome-extensions");
    if (gnomeExtBin) {
      const probe = await tryEnableLoadedGnomeExt(gnomeExtBin);
      if (probe.enabled) {
        return { enabled: true, needsRelogin: false, message: "GNOME Floating OSD installed and enabled." };
      }
      if (probe.known) {
        return {
          enabled: false,
          needsRelogin: false,
          message: "GNOME Floating OSD installed, but user extensions appear disabled in GNOME Shell.",
        };
      }
    }

    // GNOME Shell on Wayland only scans ~/.local/share/gnome-shell/extensions at session startup.
    await setGsettingsListMember("disabled-extensions", GNOME_EXT_UUID, false);
    await setGsettingsListMember("enabled-extensions", GNOME_EXT_UUID, true);
    return {
      enabled: false,
      needsRelogin: true,
      message: "GNOME Floating OSD installed and pre-enabled — re-login required to activate.",
    };
  }

  async uninstallGnomeOsd(options?: { touchSession?: boolean }): Promise<{ message: string }> {
    if (options?.touchSession ?? !this.isolatedHome) {
      const gnomeExtBin = Bun.which("gnome-extensions");
      if (gnomeExtBin) await runCommand([gnomeExtBin, "disable", GNOME_EXT_UUID]);
      await setGsettingsListMember("enabled-extensions", GNOME_EXT_UUID, false);
      await setGsettingsListMember("disabled-extensions", GNOME_EXT_UUID, false);
    }
    await $`rm -rf ${this.getGnomeOsdTargetPath()}`.nothrow().quiet();
    return { message: "GNOME Floating OSD removed." };
  }
}
