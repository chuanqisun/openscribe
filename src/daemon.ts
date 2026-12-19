#!/usr/bin/env bun
import { startApiServer } from "./api/server.ts";
import { probeAudioBackend } from "./audio/fallbacks.ts";
import { loadConfig } from "./core/config.ts";
import { OpenScribeController } from "./core/controller.ts";
import { latestWords } from "./core/format.ts";
import { joinPath, pathExists } from "./core/paths.ts";
import { SecretStore } from "./core/secrets.ts";
import { InputdClient, resolveInputdSocketPath } from "./input/inputd-client.ts";
import { ElevenLabsScribeProvider } from "./stt/elevenlabs.ts";

const ROOT_DIR = joinPath(import.meta.dir, "..");
const argv = Bun.argv.slice(2);
const args = new Set(argv);
const openUiOnStart = args.has("--open-ui");
const disableTray = args.has("--no-tray");
const disableInputd = args.has("--no-inputd");
const portFlagIdx = argv.indexOf("--port");
const portOverride = portFlagIdx >= 0 && argv[portFlagIdx + 1] ? Number(argv[portFlagIdx + 1]) : null;
const utf8Decoder = new TextDecoder();

let webviewProc: ReturnType<typeof Bun.spawn> | null = null;
let trayProc: ReturnType<typeof Bun.spawn> | null = null;
let inputdProc: ReturnType<typeof Bun.spawn> | null = null;

async function ensureInputdBinary(): Promise<string | null> {
  const binPath = joinPath(ROOT_DIR, "dist", "openscribe-inputd");
  if (await Bun.file(binPath).exists()) return binPath;

  const srcPath = joinPath(ROOT_DIR, "native", "inputd", "openscribe-inputd.c");
  const gcc = Bun.which("gcc");
  if (!gcc || !(await Bun.file(srcPath).exists())) return null;

  console.log("[openscribe] Building native input helper (dist/openscribe-inputd)...");
  const build = Bun.spawnSync(
    ["sh", "-c", `mkdir -p "${joinPath(ROOT_DIR, "dist")}" && "${gcc}" -O2 -Wall -Wextra -o "${binPath}" "${srcPath}"`],
    { stdout: "inherit", stderr: "inherit" },
  );
  return build.exitCode === 0 ? binPath : null;
}

async function isUnixSocketReachable(sockPath: string): Promise<boolean> {
  if (!(await pathExists(sockPath))) return false;
  try {
    const s = await Bun.connect({
      unix: sockPath,
      socket: { data() {}, open(sock) { sock.end(); } },
    });
    s.end();
    return true;
  } catch {
    return false;
  }
}

async function maybeSpawnInputd(socketPath: string): Promise<void> {
  if (disableInputd) return;
  if (await isUnixSocketReachable(socketPath)) {
    console.log(`[openscribe] Using existing openscribe-inputd at ${socketPath}`);
    return;
  }

  const binPath = await ensureInputdBinary();
  if (!binPath) {
    console.warn("[openscribe] openscribe-inputd unavailable; global hotkeys disabled.");
    return;
  }

  inputdProc = Bun.spawn([binPath, "--socket", socketPath], {
    stdout: "inherit",
    stderr: "inherit",
    onExit: () => {
      inputdProc = null;
    },
  });

  await Bun.sleep(140);
}

async function spawnMiniUi(url: string, activationToken?: string): Promise<void> {
  const gjs = Bun.which("gjs");
  const script = joinPath(ROOT_DIR, "shell", "webview.gjs");
  if (!gjs || !(await Bun.file(script).exists())) {
    console.log(`[openscribe] Open Mini UI in your browser: ${url}`);
    return;
  }

  // Auto-guard against WebKitGTK DMA-BUF blank-window bug on proprietary NVIDIA drivers.
  const env: Record<string, string | undefined> = { ...Bun.env };
  if (await pathExists("/proc/driver/nvidia")) {
    env.WEBKIT_DISABLE_DMABUF_RENDERER = "1";
  }
  if (activationToken) {
    env.XDG_ACTIVATION_TOKEN = activationToken;
  }

  // webview.gjs is a single-instance Gtk.Application (HANDLES_COMMAND_LINE):
  // if already open, invoking it again raises & focuses the existing window and exits cleanly.
  const proc = Bun.spawn([gjs, "-m", script, url], {
    env,
    stdout: "inherit",
    stderr: "inherit",
    onExit: () => {
      if (webviewProc === proc) webviewProc = null;
    },
  });
  if (!webviewProc || webviewProc.exitCode !== null) {
    webviewProc = proc;
  }
}

async function startTrayHelper(
  controller: OpenScribeController,
  actions: { openUi: (activationToken?: string) => void; quit: () => void },
): Promise<() => void> {
  const gjs = Bun.which("gjs");
  const script = joinPath(ROOT_DIR, "shell", "tray.gjs");
  const iconDir = joinPath(ROOT_DIR, "assets", "icons");
  if (!gjs || !(await Bun.file(script).exists())) {
    return () => {};
  }

  trayProc = Bun.spawn([gjs, "-m", script, iconDir], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });

  const sendTray = (obj: Record<string, unknown>) => {
    if (!trayProc || trayProc.exitCode !== null) return;
    try {
      const stdin = trayProc.stdin as { write(data: string): void } | undefined;
      stdin?.write(JSON.stringify(obj) + "\n");
    } catch {}
  };

  const unsub = controller.subscribe((snap) => {
    const cfg = controller.getConfig();
    const active =
      snap.state === "ptt_recording" ||
      snap.state === "double_tap_wait" ||
      snap.state === "handsfree_recording" ||
      snap.state === "committing";
    // Color-only icon indicates state; text label shows ONLY a 3-word sliding interim preview.
    const label = cfg.ui.showTrayLabel && active ? latestWords(snap.interimText, 3) : "";
    sendTray({
      type: "state",
      state: snap.state,
      paused: snap.paused,
      error: Boolean(snap.lastError),
      label,
    });
  });

  const stdout = trayProc.stdout;
  if (stdout && typeof stdout !== "number") {
    void (async () => {
      const reader = stdout.getReader();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += utf8Decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line) as { action?: string; activationToken?: string };
              switch (msg.action) {
                case "open-ui":
                  actions.openUi(msg.activationToken);
                  break;
                case "toggle-pause":
                  controller.dispatch({ type: "toggle_pause" });
                  break;
                case "handsfree-toggle":
                  controller.dispatch({ type: "handsfree_toggle" });
                  break;
                case "quit":
                  actions.quit();
                  break;
              }
            } catch {}
          }
        }
      } catch {}
    })();
  }

  return () => {
    unsub();
    try {
      trayProc?.kill("SIGTERM");
    } catch {}
    trayProc = null;
  };
}

async function main(): Promise<void> {
  // If ever launched under `bun --hot`, cleanly tear down previous instance first!
  const g = globalThis as { __openscribeCleanup?: () => Promise<void> };
  if (g.__openscribeCleanup) {
    await g.__openscribeCleanup().catch(() => {});
  }

  const config = await loadConfig();
  const socketPath = resolveInputdSocketPath(config.input.inputdSocket);

  await maybeSpawnInputd(socketPath);

  const audioBackend = await probeAudioBackend(config.audio.backend);
  const secretStore = new SecretStore();
  const sttProvider = new ElevenLabsScribeProvider(config.elevenlabs);

  let controller!: OpenScribeController;
  const inputBackend = new InputdClient(config.hotkey, {
    socketPath,
    onConnectionChange: () => controller?.notifyInputdConnectionChange(),
  });

  controller = new OpenScribeController({
    config,
    audioBackend,
    sttProvider,
    secretStore,
    inputBackend,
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
    try {
      webviewProc?.kill("SIGTERM");
    } catch {}
    controller.shutdown();
    if (inputdProc && inputdProc.exitCode === null) {
      try {
        inputdProc.kill("SIGTERM");
      } catch {}
    }
    await apiServer?.stop();
    if (shouldExit) process.exit(0);
  };
  g.__openscribeCleanup = () => teardown(false);

  apiServer = await startApiServer({
    controller,
    port: portOverride !== null && Number.isFinite(portOverride) ? portOverride : config.ui.port,
    writeRuntimeFile: portOverride === null,
    onOpenUi: () => void spawnMiniUi(apiServer.url),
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

  if (openUiOnStart) {
    await spawnMiniUi(apiServer.url);
  }

  process.on("SIGINT", () => void teardown(true));
  process.on("SIGTERM", () => void teardown(true));
}

void main();
