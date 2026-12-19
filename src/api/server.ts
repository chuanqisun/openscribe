import type { ServerWebSocket } from "bun";
import { getRuntimeDir } from "../core/config.ts";
import type { OpenScribeController } from "../core/controller.ts";
import { joinPath, writePrivateFile } from "../core/paths.ts";
import { SetupManager } from "../core/setup.ts";
import type { OpenScribeConfig } from "../core/types.ts";
import uiHtml from "../ui/index.html";

export interface RuntimeInfo {
  port: number;
  url: string;
  token: string;
  pid: number;
}

export function getRuntimeInfoPath(): string {
  return joinPath(getRuntimeDir(), "openscribe.runtime.json");
}

async function getOrCreateSessionToken(): Promise<string> {
  const tokenPath = joinPath(getRuntimeDir(), "openscribe.token");
  try {
    const existing = (await Bun.file(tokenPath).text()).trim();
    if (existing.length >= 32) return existing;
  } catch {
    // First boot in this XDG_RUNTIME_DIR tmpfs session
  }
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
  onOpenUi?: () => void;
  onQuit?: () => void;
}): Promise<ApiServerHandle> {
  const { controller, onOpenUi, onQuit } = options;
  const setupManager = new SetupManager();
  const writeRuntimeFile = options.writeRuntimeFile ?? true;
  const token = await getOrCreateSessionToken();
  const wsClients = new Set<ServerWebSocket<{ authenticated: boolean }>>();

  const unsubState = controller.subscribe((snapshot) => {
    const payload = JSON.stringify({ type: "state", data: snapshot });
    for (const ws of wsClients) {
      try {
        ws.send(payload);
      } catch {}
    }
  });

  const unsubLog = controller.subscribeLogs((entry) => {
    const payload = JSON.stringify({ type: "log", data: entry });
    for (const ws of wsClients) {
      try {
        ws.send(payload);
      } catch {}
    }
  });

  const isAuthorized = (req: Request): boolean => {
    const url = new URL(req.url);
    const qTok = url.searchParams.get("token");
    const hTok = req.headers.get("x-openscribe-token");
    const auth = req.headers.get("authorization");
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : null;
    return qTok === token || hTok === token || bearer === token;
  };

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });

  const server = Bun.serve<{ authenticated: boolean }>({
    hostname: "127.0.0.1",
    port: options.port,
    development: Bun.env.NODE_ENV !== "production",
    routes: {
      "/": uiHtml,
    },
    async fetch(req, srv) {
      const url = new URL(req.url);

      // WebSocket live feed for Mini UI, GNOME OSD extension, and external clients
      if (url.pathname === "/ws") {
        if (!isAuthorized(req)) return new Response("Unauthorized", { status: 401 });
        if (srv.upgrade(req, { data: { authenticated: true } })) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      }

      if (!url.pathname.startsWith("/api/v1/")) {
        return new Response("Not Found", { status: 404 });
      }

      if (!isAuthorized(req)) {
        return json({ error: "Unauthorized" }, 401);
      }

      try {
        if (req.method === "GET" && url.pathname === "/api/v1/state") {
          return json(controller.getSnapshot());
        }

        if (req.method === "GET" && url.pathname === "/api/v1/logs") {
          return json({ logs: controller.getLogs() });
        }

        if (req.method === "GET" && url.pathname === "/api/v1/devices") {
          const devices = await controller.listDevices();
          return json({ devices });
        }

        if (req.method === "GET" && url.pathname === "/api/v1/config") {
          return json(controller.getConfig());
        }

        if (req.method === "PATCH" && url.pathname === "/api/v1/config") {
          const patch = (await req.json()) as Partial<OpenScribeConfig>;
          const updated = await controller.updateConfig(patch);
          return json(updated);
        }

        if (req.method === "GET" && url.pathname === "/api/v1/secrets/elevenlabs") {
          return json(await controller.getSecretStatus());
        }

        if (req.method === "PUT" && url.pathname === "/api/v1/secrets/elevenlabs") {
          const body = (await req.json()) as { apiKey?: string };
          if (!body.apiKey?.trim()) return json({ error: "apiKey is required" }, 400);
          const status = await controller.setApiKey(body.apiKey);
          return json(status);
        }

        if (req.method === "DELETE" && url.pathname === "/api/v1/secrets/elevenlabs") {
          return json(await controller.clearApiKey());
        }

        if (req.method === "GET" && url.pathname === "/api/v1/setup") {
          return json(await setupManager.getStatus(controller.getSnapshot().inputd));
        }

        if (req.method === "POST" && url.pathname.startsWith("/api/v1/setup/")) {
          const rest = url.pathname.slice("/api/v1/setup/".length);
          let result: { message: string };
          switch (rest) {
            case "input-access/install":
              result = await setupManager.installInputAccess(() => controller.rescanInput());
              break;
            case "input-access/uninstall":
              result = await setupManager.uninstallInputAccess(() => controller.rescanInput());
              break;
            case "gnome-osd/install":
              result = await setupManager.installGnomeOsd();
              break;
            case "gnome-osd/uninstall":
              result = await setupManager.uninstallGnomeOsd();
              break;
            default:
              return json({ error: `Unknown setup action: ${rest}` }, 404);
          }
          controller.logMessage("info", result.message);
          const status = await setupManager.getStatus(controller.getSnapshot().inputd);
          return json({ ok: true, message: result.message, status });
        }

        if (req.method === "POST" && url.pathname.startsWith("/api/v1/action/")) {
          const action = url.pathname.slice("/api/v1/action/".length);
          switch (action) {
            case "ptt-start":
              controller.dispatch({ type: "trigger_down" });
              break;
            case "ptt-end":
              controller.dispatch({ type: "trigger_up" });
              break;
            case "handsfree-start":
              controller.dispatch({ type: "handsfree_start" });
              break;
            case "handsfree-stop":
              controller.dispatch({ type: "handsfree_stop" });
              break;
            case "handsfree-toggle":
              controller.dispatch({ type: "handsfree_toggle" });
              break;
            case "stop":
              controller.dispatch({ type: "stop_key" });
              break;
            case "cancel":
              controller.dispatch({ type: "cancel" });
              break;
            case "pause":
              controller.dispatch({ type: "pause" });
              break;
            case "resume":
              controller.dispatch({ type: "resume" });
              break;
            case "toggle-pause":
              controller.dispatch({ type: "toggle_pause" });
              break;
            case "clear-transcript":
              controller.clearTranscript();
              break;
            case "open-ui":
              onOpenUi?.();
              break;
            case "quit":
              onQuit?.();
              break;
            default:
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
        ws.send(JSON.stringify({ type: "state", data: controller.getSnapshot() }));
      },
      message(_ws, raw) {
        try {
          const msg = JSON.parse(String(raw)) as { type?: string; focused?: boolean };
          if (
            (msg.type === "ui_window_focus" || msg.type === "ui_textarea_focus") &&
            typeof msg.focused === "boolean"
          ) {
            controller.setUiWindowFocused(msg.focused);
          }
        } catch {}
      },
      close(ws) {
        wsClients.delete(ws);
        if (wsClients.size === 0) controller.setUiWindowFocused(false);
      },
    },
  });

  const actualPort = server.port ?? options.port;
  const uiUrl = `http://127.0.0.1:${actualPort}/?token=${encodeURIComponent(token)}`;
  const runtimePath = getRuntimeInfoPath();
  if (writeRuntimeFile) {
    const runtimeInfo: RuntimeInfo = {
      port: actualPort,
      url: uiUrl,
      token,
      pid: process.pid,
    };
    await writePrivateFile(runtimePath, JSON.stringify(runtimeInfo, null, 2) + "\n");
  }

  return {
    port: actualPort,
    token,
    url: uiUrl,
    async stop() {
      unsubState();
      unsubLog();
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {}
      }
      wsClients.clear();
      server.stop(true);
      if (writeRuntimeFile) {
        await Bun.file(runtimePath).delete().catch(() => {});
      }
    },
  };
}
