import { joinPath, pathExists, runCommand } from "./paths.ts";
import { getAppRoot, getEmbeddedVersion, isCompiledBinary } from "./runtime.ts";
import type { InputdStatus, SetupStatus } from "./types.ts";

const UDEV_RULE_PATH = "/etc/udev/rules.d/70-openscribe.rules";
const GNOME_EXT_UUID = "openscribe-osd@openscribe.dev";
const REPO_URL = "https://github.com/chuanqisun/openscribe";

let cachedVersion: string | null = null;

/** Formats `git describe --tags --long --always` compactly with tag + short commit ID. */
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
  if (embedded) {
    cachedVersion = embedded;
    return cachedVersion;
  }
  const gitBin = Bun.which("git");
  if (gitBin) {
    const res = await runCommand([gitBin, "-C", getAppRoot(), "describe", "--tags", "--long", "--always"]);
    if (res.ok && res.stdout) {
      cachedVersion = formatGitDescribe(res.stdout);
      return cachedVersion;
    }
  }
  cachedVersion = "dev";
  return cachedVersion;
}

function isExtensionEnabledFromInfo(stdout: string): boolean {
  return /^\s*(Enabled:\s*Yes|State:\s*(ACTIVE|ENABLED))\s*$/mi.test(stdout);
}

export class SetupManager {
  private readonly homeDir: string;
  private readonly configHome: string;

  constructor(options?: { homeDir?: string; configHome?: string }) {
    this.homeDir = options?.homeDir ?? Bun.env.HOME ?? "/tmp";
    const xdg = options?.configHome ?? Bun.env.XDG_CONFIG_HOME;
    this.configHome = xdg?.trim() ? xdg.trim() : joinPath(this.homeDir, ".config");
  }

  private getGnomeExtTarget(): string {
    return joinPath(this.homeDir, ".local", "share", "gnome-shell", "extensions", GNOME_EXT_UUID);
  }

  getAutostartPath(): string {
    return joinPath(this.configHome, "autostart", "openscribe.desktop");
  }

  async isAutostartEnabled(): Promise<boolean> {
    try {
      const text = await Bun.file(this.getAutostartPath()).text();
      return !/^\s*(Hidden=true|X-GNOME-Autostart-enabled=false)\s*$/mi.test(text);
    } catch {
      return false;
    }
  }

  async setAutostart(enabled: boolean): Promise<{ message: string }> {
    const path = this.getAutostartPath();
    if (!enabled) {
      await Bun.file(path).delete().catch(() => {});
      return { message: "Disabled start on login." };
    }

    const rootDir = getAppRoot();
    const installedBin = joinPath(this.homeDir, ".local", "bin", "openscribe");
    const execLine = (await Bun.file(installedBin).exists())
      ? installedBin
      : isCompiledBinary()
        ? process.execPath
        : `${process.execPath} ${joinPath(rootDir, "src", "daemon.ts")}`;
    const installedIcon = joinPath(
      this.homeDir,
      ".local",
      "share",
      "icons",
      "hicolor",
      "scalable",
      "apps",
      "openscribe.svg",
    );
    const iconValue = (await Bun.file(installedIcon).exists())
      ? "openscribe"
      : joinPath(rootDir, "assets", "icons", "openscribe.svg");

    const entry = [
      "[Desktop Entry]",
      "Type=Application",
      "Name=OpenScribe",
      "Comment=Speech-to-text dictation daemon",
      `Exec=${execLine}`,
      `Icon=${iconValue}`,
      "Terminal=false",
      "X-GNOME-Autostart-enabled=true",
      "",
    ].join("\n");

    await Bun.write(path, entry, { createPath: true });
    return { message: "Enabled start on login." };
  }

  async getStatus(inputd: InputdStatus): Promise<SetupStatus> {
    const [ruleInstalled, gnomeDirExists, extInstalled, autostartEnabled, appVersion] = await Promise.all([
      Bun.file(UDEV_RULE_PATH).exists(),
      pathExists(joinPath(this.homeDir, ".local", "share", "gnome-shell")),
      pathExists(this.getGnomeExtTarget()),
      this.isAutostartEnabled(),
      resolveAppVersion(),
    ]);

    const pkexecAvailable = Bun.which("pkexec") !== null;
    const gnomeExtBin = Bun.which("gnome-extensions");
    const desktop = (Bun.env.XDG_CURRENT_DESKTOP ?? "").toUpperCase();
    const gnomeSupported = Boolean(gnomeExtBin && (desktop.includes("GNOME") || gnomeDirExists));

    let extEnabled = false;
    let needsRelogin = false;

    if (gnomeSupported && extInstalled && gnomeExtBin) {
      const info = await runCommand([gnomeExtBin, "info", GNOME_EXT_UUID]);
      if (!info.ok) {
        needsRelogin = true;
      } else {
        extEnabled = isExtensionEnabledFromInfo(info.stdout);
        if (!extEnabled) {
          const en = await runCommand([gnomeExtBin, "enable", GNOME_EXT_UUID]);
          if (en.ok) {
            const recheck = await runCommand([gnomeExtBin, "info", GNOME_EXT_UUID]);
            extEnabled = recheck.ok && isExtensionEnabledFromInfo(recheck.stdout);
          }
        }
      }
    }

    return {
      inputAccess: {
        installed: ruleInstalled,
        rulePath: UDEV_RULE_PATH,
        pkexecAvailable,
        grabbedCount: inputd.grabbedNames.length,
        deniedCount: inputd.deniedNames.length,
        grabbedNames: [...inputd.grabbedNames],
        deniedNames: [...inputd.deniedNames],
      },
      gnomeOsd: {
        supported: gnomeSupported,
        installed: extInstalled,
        enabled: extEnabled,
        needsRelogin,
      },
      autostart: {
        enabled: autostartEnabled,
      },
      app: {
        version: appVersion,
        repoUrl: REPO_URL,
      },
    };
  }

  private async runPrivilegedScript(scriptName: string, onRescan?: () => void): Promise<void> {
    const pkexec = Bun.which("pkexec");
    if (!pkexec) {
      throw new Error(`pkexec not found; run ${joinPath(getAppRoot(), "scripts", scriptName)} in a terminal.`);
    }
    const res = await runCommand([pkexec, joinPath(getAppRoot(), "scripts", scriptName)]);
    if (!res.ok) {
      if (res.code === 126 || res.code === 127) throw new Error("Authorization dismissed.");
      throw new Error(res.stderr || res.stdout || `${scriptName} failed (exit ${res.code})`);
    }
    onRescan?.();
    await Bun.sleep(250);
  }

  async installInputAccess(onRescan?: () => void): Promise<{ message: string }> {
    await this.runPrivilegedScript("install-input-access.sh", onRescan);
    return { message: "All keyboards activated immediately (no relogin needed)." };
  }

  async uninstallInputAccess(onRescan?: () => void): Promise<{ message: string }> {
    await this.runPrivilegedScript("uninstall-input-access.sh", onRescan);
    return { message: "Keyboard udev rule removed and default ACLs restored." };
  }

  async installGnomeOsd(): Promise<{ message: string }> {
    const res = await runCommand([joinPath(getAppRoot(), "scripts", "install-gnome-osd.sh")]);
    if (!res.ok) {
      throw new Error(res.stderr || res.stdout || `install-gnome-osd.sh failed (exit ${res.code})`);
    }
    return {
      message: res.stdout.includes("Enabled GNOME Shell extension")
        ? "GNOME Floating OSD installed and enabled."
        : "Installed and pre-enabled — activates automatically on next login.",
    };
  }

  async uninstallGnomeOsd(): Promise<{ message: string }> {
    const res = await runCommand([joinPath(getAppRoot(), "scripts", "uninstall-gnome-osd.sh")]);
    if (!res.ok) {
      throw new Error(res.stderr || res.stdout || `uninstall-gnome-osd.sh failed (exit ${res.code})`);
    }
    return { message: "GNOME Floating OSD removed." };
  }
}
