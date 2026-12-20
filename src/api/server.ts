import type { ServerWebSocket } from "bun";
import { getRuntimeDir } from "../core/config.ts";
import type { OpenScribeController } from "../core/controller.ts";
import { joinPath, writePrivateFile } from "../core/paths.ts";
import { isCompiledBinary } from "../core/runtime.ts";
import { SetupManager } from "../core/setup.ts";
import type { HotkeyInputEvent, OpenScribeConfig, StateBroadcast, StateSnapshot } from "../core/types.ts";
import uiHtml from "../ui/index.html";

export interface RuntimeInfo {
  port: number;
  url: string;
  token: string;
  pid: number;
}

interface WsClientData {
  uiFocused: boolean;
  isUi: boolean;
}

const omitTranscript = (snap: StateSnapshot): StateBroadcast => {
  const { lastTranscript: _, ...slim } = snap;
  return slim;
};

const DISPATCH_ACTIONS: Record<string, HotkeyInputEvent["type"]> = {
  "ptt-start": "ptt_start",
  "ptt-end": "ptt_end",
  "trigger-down": "trigger_down",
  "trigger-up": "trigger_up",
  "handsfree-start": "handsfree_start",
  "handsfree-stop": "handsfree_stop",
  "handsfree-toggle": "handsfree_toggle",
  stop: "stop_key",
  cancel: "cancel",
  pause: "pause",
  resume: "resume",
  "toggle-pause": "toggle_pause",
};

export function getRuntimeInfoPath(): string {
  return joinPath(getRuntimeDir(), "openscribe.runtime.json");
}

/**
 * Checks whether an OpenScribe daemon is already alive at `runtimePath`.
 * If so, optionally forwards `open-ui` (with Wayland activation token) and returns its PID.
 */
export async function tryHandoffToRunningDaemon(options: {
  openUi: boolean;
  activationToken?: string;
  runtimePath?: string;
}): Promise<number | null> {
  try {
    const rt = (await Bun.file(options.runtimePath ?? getRuntimeInfoPath()).json()) as RuntimeInfo;
    if (!rt?.port || !rt?.token) return null;
    const url = `http://127.0.0.1:${rt.port}${options.openUi ? "/api/v1/action/open-ui" : "/api/v1/state"}`;
    const headers: Record<string, string> = { "X-OpenScribe-Token": rt.token };
    if (options.openUi) headers["Content-Type"] = "application/json";
    const resp = await fetch(url, {
      method: options.openUi ? "POST" : "GET",
      headers,
      body: options.openUi ? JSON.stringify({ activationToken: options.activationToken }) : undefined,
      signal: AbortSignal.timeout(500),
    });
    return resp.ok ? rt.pid : null;
  } catch {
    return null;
  }
}

async function getOrCreateSessionToken(): Promise<string> {
  const tokenPath = joinPath(getRuntimeDir(), "openscribe.token");
  try {
    const existing = (await Bun.file(tokenPath).text()).trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const fresh = crypto.getRandomValues(new Uint8Array(24)).toHex();
  await writePrivateFile(tokenPath, fresh + "\n");
  return fresh;
}

export interface ApiServerHandle {
  port: number;
  token: string;
  url: string;
  stop(): Promise<void>;
}

export async function startApiServer(options: {
  controller: OpenScribeController;
  port: number;
  writeRuntimeFile?: boolean;
  onEnsureInputd?: () => Promise<void>;
  onOpenUi?: (activationToken?: string) => void;
  onQuit?: () => void;
}): Promise<ApiServerHandle> {
  const { controller, onOpenUi, onQuit } = options;
  const setupManager = new SetupManager();
  const writeRuntimeFile = options.writeRuntimeFile ?? true;
  const token = await getOrCreateSessionToken();
  const wsClients = new Set<ServerWebSocket<WsClientData>>();

  const broadcast = (payload: string, filter?: (ws: ServerWebSocket<WsClientData>) => boolean) => {
    for (const ws of wsClients) {
      if (filter && !filter(ws)) continue;
      try {
        ws.send(payload);
      } catch {}
    }
  };

  const syncUiFocus = () => {
    let anyFocused = false;
    for (const ws of wsClients) {
      if (ws.data.uiFocused) {
        anyFocused = true;
        break;
      }
    }
    controller.setUiWindowFocused(anyFocused);
  };

  let lastUiTranscript = controller.getSnapshot().lastTranscript;
  const unsubState = controller.subscribe((snapshot) => {
    if (wsClients.size === 0) return;
    let uiCount = 0;
    for (const ws of wsClients) if (ws.data.isUi) uiCount++;
    const sendFullToUi =
      uiCount > 0 &&
      snapshot.lastTranscript !== lastUiTranscript &&
      (snapshot.speakerMode === "everyone_with_names" || snapshot.lastTranscript === "");

    if (sendFullToUi) {
      lastUiTranscript = snapshot.lastTranscript;
      broadcast(JSON.stringify({ type: "state", data: snapshot }), (ws) => ws.data.isUi);
      if (uiCount < wsClients.size) {
        broadcast(JSON.stringify({ type: "state", data: omitTranscript(snapshot) }), (ws) => !ws.data.isUi);
      }
      return;
    }
    broadcast(JSON.stringify({ type: "state", data: omitTranscript(snapshot) }));
  });
  const unsubRms = controller.subscribeRms((level) => {
    if (wsClients.size === 0) return;
    broadcast(JSON.stringify({ type: "rms", level }), (ws) => ws.data.isUi);
  });
  const unsubLog = controller.subscribeLogs((entry) => {
    if (wsClients.size === 0) return;
    broadcast(JSON.stringify({ type: "log", data: entry }), (ws) => ws.data.isUi);
  });

  const isAuthorized = (req: Request, url: URL): boolean => {
    const auth = req.headers.get("authorization");
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : null;
    return (
      url.searchParams.get("token") === token ||
      req.headers.get("x-openscribe-token") === token ||
      bearer === token
    );
  };

  const json = (data: unknown, status = 200) => Response.json(data, { status });

  const setupHandlers: Record<string, () => Promise<{ message: string }>> = {
    "input-access/install": () =>
      setupManager.installInputAccess(
        () => (options.onEnsureInputd ? options.onEnsureInputd() : controller.rescanInput()),
        () => controller.getSnapshot().inputd,
      ),
    "input-access/uninstall": () => setupManager.uninstallInputAccess(() => controller.rescanInput()),
    "gnome-osd/install": () => setupManager.installGnomeOsd(),
    "gnome-osd/uninstall": () => setupManager.uninstallGnomeOsd(),
    "autostart/enable": () => setupManager.setAutostart(true),
    "autostart/disable": () => setupManager.setAutostart(false),
  };

  const server = Bun.serve<WsClientData>({
    hostname: "127.0.0.1",
    port: options.port,
    development: !isCompiledBinary() && Bun.env.NODE_ENV !== "production",
    routes: { "/": uiHtml },
    async fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        if (!isAuthorized(req, url)) return new Response("Unauthorized", { status: 401 });
        const isUi = url.searchParams.get("role") !== "osd";
        if (srv.upgrade(req, { data: { uiFocused: false, isUi } })) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      }

      if (!url.pathname.startsWith("/api/v1/")) return new Response("Not Found", { status: 404 });
      if (!isAuthorized(req, url)) return json({ error: "Unauthorized" }, 401);

      const route = `${req.method} ${url.pathname}`;
      try {
        switch (route) {
          case "GET /api/v1/state":
            return json(controller.getSnapshot());
          case "GET /api/v1/logs":
            return json({ logs: controller.getLogs() });
          case "GET /api/v1/devices":
            return json({ devices: await controller.listDevices() });
          case "GET /api/v1/config":
            return json(controller.getConfig());
          case "PATCH /api/v1/config":
            return json(await controller.updateConfig((await req.json()) as Partial<OpenScribeConfig>));
          case "GET /api/v1/secrets/elevenlabs":
            return json(await controller.getSecretStatus());
          case "PUT /api/v1/secrets/elevenlabs": {
            const body = (await req.json()) as { apiKey?: string };
            if (!body.apiKey?.trim()) return json({ error: "apiKey is required" }, 400);
            return json(await controller.setApiKey(body.apiKey));
          }
          case "DELETE /api/v1/secrets/elevenlabs":
            return json(await controller.clearApiKey());
          case "GET /api/v1/setup":
            return json(await setupManager.getStatus(controller.getSnapshot().inputd));
        }

        if (req.method === "POST" && url.pathname.startsWith("/api/v1/setup/")) {
          const rest = url.pathname.slice("/api/v1/setup/".length);
          const handler = setupHandlers[rest];
          if (!handler) return json({ error: `Unknown setup action: ${rest}` }, 404);
          const result = await handler();
          controller.logMessage("info", result.message);
          const status = await setupManager.getStatus(controller.getSnapshot().inputd);
          return json({ ok: true, message: result.message, status });
        }

        if (req.method === "POST" && url.pathname.startsWith("/api/v1/action/")) {
          const action = url.pathname.slice("/api/v1/action/".length);
          const eventType = DISPATCH_ACTIONS[action];
          if (eventType) {
            controller.dispatch({ type: eventType });
          } else if (action === "clear-transcript") {
            controller.clearTranscript();
          } else if (action === "open-ui") {
            let activationToken: string | undefined;
            try {
              const body = (await req.json()) as { activationToken?: string };
              if (typeof body.activationToken === "string" && body.activationToken.trim()) {
                activationToken = body.activationToken.trim();
              }
            } catch {}
            onOpenUi?.(activationToken);
          } else if (action === "quit") {
            onQuit?.();
          } else {
            return json({ error: `Unknown action: ${action}` }, 404);
          }
          return json({ ok: true, state: controller.getSnapshot().state });
        }

        return json({ error: "Not Found" }, 404);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    },
    websocket: {
      open(ws) {
        wsClients.add(ws);
        const snap = controller.getSnapshot();
        ws.send(JSON.stringify({ type: "state", data: ws.data.isUi ? snap : omitTranscript(snap) }));
      },
      message(ws, raw) {
        try {
          const msg = JSON.parse(String(raw)) as { type?: string; focused?: boolean };
          if (msg.type === "ui_window_focus" && typeof msg.focused === "boolean") {
            ws.data.uiFocused = msg.focused;
            syncUiFocus();
          }
        } catch {}
      },
      close(ws) {
        wsClients.delete(ws);
        syncUiFocus();
      },
    },
  });

  const actualPort = server.port ?? options.port;
  const uiUrl = `http://127.0.0.1:${actualPort}/?token=${encodeURIComponent(token)}`;
  const runtimePath = getRuntimeInfoPath();
  if (writeRuntimeFile) {
    const runtimeInfo: RuntimeInfo = { port: actualPort, url: uiUrl, token, pid: process.pid };
    await writePrivateFile(runtimePath, JSON.stringify(runtimeInfo, null, 2) + "\n");
  }

  return {
    port: actualPort,
    token,
    url: uiUrl,
    async stop() {
      unsubState();
      unsubRms();
      unsubLog();
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {}
      }
      wsClients.clear();
      controller.setUiWindowFocused(false);
      server.stop(true);
      if (writeRuntimeFile) {
        await Bun.file(runtimePath).delete().catch(() => {});
      }
    },
  };
}
