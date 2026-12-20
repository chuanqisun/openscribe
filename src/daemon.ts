#!/usr/bin/env bun
import { startApiServer, tryHandoffToRunningDaemon } from "./api/server.ts";
import { probeAudioBackend } from "./audio/fallbacks.ts";
import { loadConfig } from "./core/config.ts";
import { OpenScribeController } from "./core/controller.ts";
import { latestWords } from "./core/format.ts";
import { joinPath, pathExists, readStreamLines } from "./core/paths.ts";
import {
  ensureRuntimeAssets,
  getAppRoot,
  installDesktopIntegration,
  isCompiledBinary,
} from "./core/runtime.ts";
import { SecretStore } from "./core/secrets.ts";
import { resolveAppVersion } from "./core/setup.ts";
import {
  SUPPORTED_LANGUAGES,
  isActiveDictationState,
  type QuickSettingsPatch,
} from "./core/types.ts";
import { runCtl } from "./ctl.ts";
import { IbusTextInjector } from "./input/ibus-injector.ts";
import { InputdClient, resolveInputdSocketPath } from "./input/inputd-client.ts";
import { ElevenLabsScribeProvider } from "./stt/elevenlabs.ts";

const CLI_HELP = `OpenScribe — Lightweight Linux Wayland speech-to-text dictation

Usage:
  openscribe [options]             Start daemon (or raise UI if already running)
  openscribe ctl <command>         Control a running daemon (status, open-ui, quit, ...)
  openscribe install [--autostart] Register app menu entry, icon, and runtime helpers
  openscribe --version             Print version

Options:
  --open-ui                        Open Mini UI window immediately
  --no-tray                        Disable system tray icon
  --no-inputd                      Disable native keyboard hotkey daemon
  --port <port>                    Override HTTP/UI port
`;

let webviewProc: ReturnType<typeof Bun.spawn> | null = null;
let trayProc: ReturnType<typeof Bun.spawn> | null = null;
let inputdProc: ReturnType<typeof Bun.spawn> | null = null;

async function ensureInputdBinary(): Promise<string | null> {
  const rootDir = getAppRoot();
  const binPath = joinPath(rootDir, "dist", "openscribe-inputd");
  if (isCompiledBinary()) return (await Bun.file(binPath).exists()) ? binPath : null;

  const srcPath = joinPath(rootDir, "native", "inputd", "openscribe-inputd.c");
  const [binStat, srcStat] = await Promise.all([
    Bun.file(binPath).stat().catch(() => null),
    Bun.file(srcPath).stat().catch(() => null),
  ]);
  if (binStat && (!srcStat || binStat.mtimeMs >= srcStat.mtimeMs)) return binPath;

  const gcc = Bun.which("gcc");
  if (!gcc || !srcStat) return binStat ? binPath : null;

  console.log("[openscribe] Building native input helper (dist/openscribe-inputd)...");
  const build = Bun.spawnSync(
    ["sh", "-c", `mkdir -p "$1" && "$2" -O2 -Wall -Wextra -o "$3" "$4"`, "--", joinPath(rootDir, "dist"), gcc, binPath, srcPath],
    { stdout: "inherit", stderr: "inherit" },
  );
  return build.exitCode === 0 ? binPath : binStat ? binPath : null;
}

async function isUnixSocketReachable(sockPath: string): Promise<boolean> {
  try {
    const s = await Bun.connect({ unix: sockPath, socket: { data() {}, open(sock) { sock.end(); } } });
    s.end();
    return true;
  } catch {
    return false;
  }
}

async function maybeSpawnInputd(socketPath: string, disableInputd: boolean): Promise<boolean> {
  if (disableInputd) return false;
  if (await isUnixSocketReachable(socketPath)) {
    console.log(`[openscribe] Using existing openscribe-inputd at ${socketPath}`);
    return true;
  }

  if (!inputdProc || inputdProc.exitCode !== null) {
    const binPath = await ensureInputdBinary();
    if (!binPath) {
      console.warn("[openscribe] openscribe-inputd unavailable; global hotkeys disabled.");
      return false;
    }

    inputdProc = Bun.spawn([binPath, "--socket", socketPath], {
      stdout: "inherit",
      stderr: "inherit",
      onExit: () => { inputdProc = null; },
    });
  }

  const deadline = performance.now() + 500;
  while (inputdProc && performance.now() < deadline) {
    if (await isUnixSocketReachable(socketPath)) return true;
    await Bun.sleep(10);
  }
  return false;
}

async function spawnMiniUi(url: string, activationToken?: string): Promise<void> {
  const gjs = Bun.which("gjs");
  const script = joinPath(getAppRoot(), "shell", "webview.gjs");
  if (!gjs || !(await Bun.file(script).exists())) {
    console.log(`[openscribe] Open Mini UI in your browser: ${url}`);
    return;
  }

  const env: Record<string, string | undefined> = { ...Bun.env };
  if (await pathExists("/proc/driver/nvidia")) env.WEBKIT_DISABLE_DMABUF_RENDERER = "1";
  if (activationToken) env.XDG_ACTIVATION_TOKEN = activationToken;

  const proc = Bun.spawn([gjs, "-m", script, url], {
    env,
    stdout: "inherit",
    stderr: "inherit",
    onExit: () => { if (webviewProc === proc) webviewProc = null; },
  });
  if (!webviewProc || webviewProc.exitCode !== null) webviewProc = proc;
}

async function startTrayHelper(
  controller: OpenScribeController,
  actions: { openUi: (activationToken?: string) => void; quit: () => void },
): Promise<() => void> {
  const gjs = Bun.which("gjs");
  const rootDir = getAppRoot();
  const script = joinPath(rootDir, "shell", "tray.gjs");
  if (!gjs || !(await Bun.file(script).exists())) return () => {};

  trayProc = Bun.spawn([gjs, "-m", script, joinPath(rootDir, "assets", "icons")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });

  const writeTrayLine = (line: string) => {
    if (!trayProc || trayProc.exitCode !== null) return;
    try { (trayProc.stdin as { write(data: string): void } | undefined)?.write(line + "\n"); } catch {}
  };

  let devicesBusy = false;
  let lastDevicesPayload = "";
  const pushDevices = async () => {
    if (devicesBusy || !trayProc || trayProc.exitCode !== null) return;
    devicesBusy = true;
    try {
      const devices = await controller.listDevices();
      const payload = JSON.stringify({
        type: "devices",
        devices: devices.map((d) => ({ id: d.id, label: d.label, isDefault: d.isDefault })),
      });
      if (payload !== lastDevicesPayload) {
        lastDevicesPayload = payload;
        writeTrayLine(payload);
      }
    } catch {} finally {
      devicesBusy = false;
    }
  };

  writeTrayLine(JSON.stringify({ type: "init", languages: SUPPORTED_LANGUAGES }));
  void pushDevices();

  let lastPayload = "";
  const pushTrayState = (snap: ReturnType<OpenScribeController["getSnapshot"]>) => {
    if (!trayProc || trayProc.exitCode !== null) return;
    const label =
      controller.getConfig().ui.showTrayLabel && isActiveDictationState(snap.state)
        ? latestWords(snap.interimText, 3)
        : "";
    const payload = JSON.stringify({
      type: "state",
      state: snap.state,
      paused: snap.paused,
      error: Boolean(snap.lastError),
      label,
      deviceId: snap.activeDeviceId,
      speakerMode: snap.speakerMode,
      language: snap.language,
      secondaryLanguage: snap.secondaryLanguage,
      multilangMode: snap.multilangMode,
      commitStrategy: snap.commitStrategy,
      noVerbatim: snap.noVerbatim,
    });
    if (payload === lastPayload) return;
    lastPayload = payload;
    writeTrayLine(payload);
  };
  const unsub = controller.subscribe(pushTrayState);
  pushTrayState(controller.getSnapshot());

  type TrayMsg = { action?: string; activationToken?: string; patch?: QuickSettingsPatch };
  const handlers: Record<string, (msg: TrayMsg) => void> = {
    "open-ui": (m) => actions.openUi(m.activationToken),
    "toggle-pause": () => controller.dispatch({ type: "toggle_pause" }),
    "handsfree-toggle": () => controller.dispatch({ type: "handsfree_toggle" }),
    "update-dictation": (m) => { if (m.patch) void controller.updateDictationOptions(m.patch); },
    "refresh-devices": () => void pushDevices(),
    quit: () => actions.quit(),
  };
  readStreamLines(trayProc.stdout, (line) => {
    try {
      const msg = JSON.parse(line) as TrayMsg;
      if (msg.action) handlers[msg.action]?.(msg);
    } catch {}
  });

  return () => {
    unsub();
    try { trayProc?.kill("SIGTERM"); } catch {}
    trayProc = null;
  };
}

export async function runDaemonCli(argv = Bun.argv.slice(2)): Promise<void> {
  const first = argv[0];
  if (first === "-v" || first === "--version") return console.log(await resolveAppVersion());
  if (first === "-h" || first === "--help") return console.log(CLI_HELP);
  if (first === "ctl") return runCtl(argv.slice(1));
  if (first === "install") {
    const res = await installDesktopIntegration({ autostart: argv.includes("--autostart") });
    if (res.gnomeOsdMessage) console.log(res.gnomeOsdMessage);
    return;
  }

  const args = new Set(argv);
  const openUiOnStart = args.has("--open-ui");
  const disableTray = args.has("--no-tray");
  const disableInputd = args.has("--no-inputd");
  const portIdx = argv.indexOf("--port");
  const portOverride = portIdx >= 0 && argv[portIdx + 1] ? Number(argv[portIdx + 1]) : null;

  const g = globalThis as { __openscribeCleanup?: () => Promise<void> };
  if (g.__openscribeCleanup) {
    await g.__openscribeCleanup().catch(() => {});
  } else if (portOverride === null) {
    const existingPid = await tryHandoffToRunningDaemon({
      openUi: openUiOnStart,
      activationToken: Bun.env.XDG_ACTIVATION_TOKEN,
    });
    if (existingPid !== null) {
      console.log(
        openUiOnStart
          ? `[openscribe] Already running (pid ${existingPid}); opened existing Mini UI.`
          : `[openscribe] Already running (pid ${existingPid}).`,
      );
      process.exit(0);
    }
  }

  await ensureRuntimeAssets();

  const config = await loadConfig();
  const socketPath = resolveInputdSocketPath(config.input.inputdSocket);
  await maybeSpawnInputd(socketPath, disableInputd);

  const audioBackend = await probeAudioBackend(config.audio.backend);
  const secretStore = new SecretStore();
  const sttProvider = new ElevenLabsScribeProvider(config.elevenlabs);

  let controller!: OpenScribeController;
  const inputBackend = new InputdClient(config.hotkey, {
    socketPath,
    onConnectionChange: () => controller?.notifyInputdConnectionChange(),
  });
  const textInjector = new IbusTextInjector({ fallback: inputBackend });

  controller = new OpenScribeController({
    config,
    audioBackend,
    sttProvider,
    secretStore,
    inputBackend,
    textInjector,
    onConfigUpdated: (updated) => sttProvider.updateConfig(updated.elevenlabs),
  });
  await controller.init();

  let stopTray = () => {};
  let apiServer!: Awaited<ReturnType<typeof startApiServer>>;
  let exiting = false;

  const teardown = async (shouldExit: boolean) => {
    if (exiting) return;
    exiting = true;
    stopTray();
    try { webviewProc?.kill("SIGTERM"); } catch {}
    controller.shutdown();
    if (inputdProc && inputdProc.exitCode === null) {
      try { inputdProc.kill("SIGTERM"); } catch {}
    }
    await apiServer?.stop();
    if (shouldExit) process.exit(0);
  };
  g.__openscribeCleanup = () => teardown(false);

  apiServer = await startApiServer({
    controller,
    port: portOverride !== null && Number.isFinite(portOverride) ? portOverride : config.ui.port,
    writeRuntimeFile: portOverride === null,
    onEnsureInputd: disableInputd
      ? undefined
      : async () => {
          if (controller.getSnapshot().inputd.connected || (await maybeSpawnInputd(socketPath, false))) {
            await controller.rescanInput();
          }
        },
    onOpenUi: (token) => void spawnMiniUi(apiServer.url, token),
    onQuit: () => void teardown(true),
  });

  console.log(`[openscribe] Daemon listening on http://127.0.0.1:${apiServer.port}`);
  console.log(`[openscribe] Mini UI URL: ${apiServer.url}`);
  console.log(`[openscribe] Audio backend: ${audioBackend?.name ?? "none"}`);

  if (config.ui.enableTray && !disableTray) {
    stopTray = await startTrayHelper(controller, {
      openUi: (token) => void spawnMiniUi(apiServer.url, token),
      quit: () => void teardown(true),
    });
  }
  if (openUiOnStart) await spawnMiniUi(apiServer.url);

  process.on("SIGINT", () => void teardown(true));
  process.on("SIGTERM", () => void teardown(true));
}

if (import.meta.main) void runDaemonCli();
