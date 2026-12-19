import { $ } from "bun";
import { dirnamePath, joinPath, pathExists } from "./paths.ts";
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

function getGnomeExtSource(): string {
  return joinPath(ROOT_DIR, "shell", "gnome-osd");
}

async function runCmd(cmd: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code };
}

export class SetupManager {
  async getStatus(inputd: InputdStatus): Promise<SetupStatus> {
    const ruleInstalled = await Bun.file(UDEV_RULE_PATH).exists();
    const pkexecAvailable = Bun.which("pkexec") !== null;

    const gnomeExtBin = Bun.which("gnome-extensions");
    const desktop = (Bun.env.XDG_CURRENT_DESKTOP ?? "").toUpperCase();
    const gnomeDirExists = await pathExists(joinPath(getHomeDir(), ".local", "share", "gnome-shell"));
    const gnomeSupported = Boolean(gnomeExtBin && (desktop.includes("GNOME") || gnomeDirExists));

    const extTarget = getGnomeExtTarget();
    const extInstalled = await pathExists(extTarget);
    let extEnabled = false;
    let needsRelogin = false;

    if (gnomeSupported && extInstalled && gnomeExtBin) {
      const info = await runCmd([gnomeExtBin, "info", GNOME_EXT_UUID]);
      if (!info.ok) {
        needsRelogin = true;
      } else {
        const enabledList = await runCmd([gnomeExtBin, "list", "--enabled"]);
        extEnabled = enabledList.ok && enabledList.stdout.split(/\r?\n/).includes(GNOME_EXT_UUID);
        // Self-heal: if installed & discovered after relogin but not yet enabled, enable automatically.
        if (!extEnabled) {
          const en = await runCmd([gnomeExtBin, "enable", GNOME_EXT_UUID]);
          if (en.ok) {
            const recheck = await runCmd([gnomeExtBin, "list", "--enabled"]);
            extEnabled = recheck.ok && recheck.stdout.split(/\r?\n/).includes(GNOME_EXT_UUID);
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

  async installInputAccess(onRescan?: () => void): Promise<{ message: string }> {
    const pkexec = Bun.which("pkexec");
    if (!pkexec) {
      throw new Error("pkexec not found; run ./scripts/install-input-access.sh in a terminal.");
    }
    const script = joinPath(ROOT_DIR, "scripts", "install-input-access.sh");
    const res = await runCmd([pkexec, script]);
    if (!res.ok) {
      if (res.code === 126 || res.code === 127) {
        throw new Error("Authorization dismissed.");
      }
      throw new Error(res.stderr || res.stdout || `Install failed (exit ${res.code})`);
    }
    onRescan?.();
    await Bun.sleep(250);
    return { message: "All keyboards activated immediately (no relogin needed)." };
  }

  async uninstallInputAccess(onRescan?: () => void): Promise<{ message: string }> {
    const pkexec = Bun.which("pkexec");
    if (!pkexec) {
      throw new Error("pkexec not found; run ./scripts/uninstall-input-access.sh in a terminal.");
    }
    const script = joinPath(ROOT_DIR, "scripts", "uninstall-input-access.sh");
    const res = await runCmd([pkexec, script]);
    if (!res.ok) {
      if (res.code === 126 || res.code === 127) {
        throw new Error("Authorization dismissed.");
      }
      throw new Error(res.stderr || res.stdout || `Uninstall failed (exit ${res.code})`);
    }
    onRescan?.();
    await Bun.sleep(250);
    return { message: "Keyboard udev rule removed and default ACLs restored." };
  }

  async installGnomeOsd(): Promise<{ message: string }> {
    const src = getGnomeExtSource();
    const target = getGnomeExtTarget();
    const extDir = dirnamePath(target);
    await $`mkdir -p ${extDir} && rm -rf ${target} && ln -sfn ${src} ${target}`.quiet();

    const gnomeExtBin = Bun.which("gnome-extensions");
    if (gnomeExtBin) {
      const info = await runCmd([gnomeExtBin, "info", GNOME_EXT_UUID]);
      if (info.ok) {
        await runCmd([gnomeExtBin, "enable", GNOME_EXT_UUID]);
        return { message: "GNOME Floating OSD installed and enabled." };
      }
    }

    const gsettings = Bun.which("gsettings");
    if (gsettings) {
      const cur = await runCmd([gsettings, "get", "org.gnome.shell", "enabled-extensions"]);
      if (cur.ok && !cur.stdout.includes(GNOME_EXT_UUID)) {
        const next =
          cur.stdout === "@as []" || cur.stdout === "[]"
            ? `['${GNOME_EXT_UUID}']`
            : cur.stdout.replace(/\]$/, `, '${GNOME_EXT_UUID}']`);
        await runCmd([gsettings, "set", "org.gnome.shell", "enabled-extensions", next]);
      }
    }

    return {
      message: "Installed and pre-enabled — activates automatically on next login.",
    };
  }

  async uninstallGnomeOsd(): Promise<{ message: string }> {
    const gnomeExtBin = Bun.which("gnome-extensions");
    if (gnomeExtBin) {
      await runCmd([gnomeExtBin, "disable", GNOME_EXT_UUID]);
    }
    const target = getGnomeExtTarget();
    if (await pathExists(target)) {
      await $`rm -rf ${target}`.quiet();
    }
    return { message: "GNOME Floating OSD removed." };
  }
}
