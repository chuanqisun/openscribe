import { joinPath, pathExists, runCommand } from "./paths.ts";
import type { InputdStatus, SetupStatus } from "./types.ts";

const ROOT_DIR = joinPath(import.meta.dir, "..", "..");
const UDEV_RULE_PATH = "/etc/udev/rules.d/70-openscribe.rules";
const GNOME_EXT_UUID = "openscribe-osd@openscribe.dev";

function getHomeDir(): string {
  return Bun.env.HOME ?? "/tmp";
}

function getGnomeExtTarget(): string {
  return joinPath(getHomeDir(), ".local", "share", "gnome-shell", "extensions", GNOME_EXT_UUID);
}

function isExtensionEnabledFromInfo(stdout: string): boolean {
  return /^\s*(Enabled:\s*Yes|State:\s*(ACTIVE|ENABLED))\s*$/mi.test(stdout);
}

export class SetupManager {
  async getStatus(inputd: InputdStatus): Promise<SetupStatus> {
    const [ruleInstalled, gnomeDirExists, extInstalled] = await Promise.all([
      Bun.file(UDEV_RULE_PATH).exists(),
      pathExists(joinPath(getHomeDir(), ".local", "share", "gnome-shell")),
      pathExists(getGnomeExtTarget()),
    ]);

    const pkexecAvailable = Bun.which("pkexec") !== null;
    const gnomeExtBin = Bun.which("gnome-extensions");
    const desktop = (Bun.env.XDG_CURRENT_DESKTOP ?? "").toUpperCase();
    const gnomeSupported = Boolean(gnomeExtBin && (desktop.includes("GNOME") || gnomeDirExists));

    let extEnabled = false;
    let needsRelogin = false;

    if (gnomeSupported && extInstalled && gnomeExtBin) {
      // Single D-Bus query via `gnome-extensions info` (2.7x faster than info + list --enabled).
      const info = await runCommand([gnomeExtBin, "info", GNOME_EXT_UUID]);
      if (!info.ok) {
        needsRelogin = true;
      } else {
        extEnabled = isExtensionEnabledFromInfo(info.stdout);
        // Self-heal: if installed & discovered after relogin but disabled, enable automatically.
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
    };
  }

  private async runPrivilegedScript(
    scriptName: string,
    onRescan?: () => void,
  ): Promise<void> {
    const pkexec = Bun.which("pkexec");
    if (!pkexec) {
      throw new Error(`pkexec not found; run ./scripts/${scriptName} in a terminal.`);
    }
    const res = await runCommand([pkexec, joinPath(ROOT_DIR, "scripts", scriptName)]);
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
    const res = await runCommand([joinPath(ROOT_DIR, "scripts", "install-gnome-osd.sh")]);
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
    const res = await runCommand([joinPath(ROOT_DIR, "scripts", "uninstall-gnome-osd.sh")]);
    if (!res.ok) {
      throw new Error(res.stderr || res.stdout || `uninstall-gnome-osd.sh failed (exit ${res.code})`);
    }
    return { message: "GNOME Floating OSD removed." };
  }
}
