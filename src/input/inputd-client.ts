import { getRuntimeDir, resolveEvdevCode } from "../core/config.ts";
import { createLineParser, joinPath } from "../core/paths.ts";
import type { HotkeyConfig, HotkeyInputEvent, InputdStatus } from "../core/types.ts";
import type { InputBackend } from "./backend.ts";

type BunSocket = Awaited<ReturnType<typeof Bun.connect>>;

export function resolveInputdSocketPath(configured?: string): string {
  if (configured?.trim()) return configured.trim();
  return joinPath(getRuntimeDir(), "openscribe-inputd.sock");
}

/**
 * Connects to `openscribe-inputd` over Unix domain socket (NDJSON) for both:
 * - Global hotkey interception (Super+V tap/hold, dynamic Escape grab)
 * - Unified uinput virtual keyboard text injection
 *
 * Reconnects with exponential backoff if `openscribe-inputd` starts or restarts later.
 */
export class InputdClient implements InputBackend {
  private readonly socketPath: string;
  private socket: BunSocket | null = null;
  private connected = false;
  private connecting = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 150;
  private readonly parser: ReturnType<typeof createLineParser>;
  private onEvent: ((ev: HotkeyInputEvent) => void) | null = null;
  private readonly onConnectionChange?: (status: InputdStatus) => void;
  private currentBinding: HotkeyConfig;
  private grabEscape = false;
  private grabbedNames: string[] = [];
  private deniedNames: string[] = [];
  private readonly pendingTypeResolves: Array<() => void> = [];
  private readonly pendingHelloResolves: Array<() => void> = [];

  constructor(
    binding: HotkeyConfig,
    options?: {
      socketPath?: string;
      onConnectionChange?: (status: InputdStatus) => void;
    },
  ) {
    this.currentBinding = { ...binding };
    this.socketPath = resolveInputdSocketPath(options?.socketPath);
    this.onConnectionChange = options?.onConnectionChange;
    this.parser = createLineParser((line) => this.handleMessage(line));
  }

  getStatus(): InputdStatus {
    return {
      connected: this.connected,
      grabbedNames: [...this.grabbedNames],
      deniedNames: [...this.deniedNames],
    };
  }

  start(onEvent: (event: HotkeyInputEvent) => void): void {
    this.onEvent = onEvent;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.flushWaiters(this.pendingTypeResolves);
    this.flushWaiters(this.pendingHelloResolves);
    try {
      this.socket?.end();
    } catch {}
    this.socket = null;
    this.setConnected(false);
  }

  updateBinding(config: HotkeyConfig): void {
    this.currentBinding = { ...config };
    this.sendJson({
      type: "set_binding",
      modifier: resolveEvdevCode(config.modifier, 125),
      key: resolveEvdevCode(config.key, 47),
      stop_key: resolveEvdevCode(config.stopKey, 1),
    });
  }

  setGrabEscape(enabled: boolean): void {
    if (this.grabEscape === enabled) return;
    this.grabEscape = enabled;
    this.sendJson({ type: "set_grab_escape", enabled });
  }

  rescan(timeoutMs = 700): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const waitHello = this.awaitWaiter(this.pendingHelloResolves, timeoutMs);
    if (this.connected) {
      this.sendJson({ type: "rescan" });
      return waitHello;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectDelayMs = 150;
    void this.connect();
    return waitHello;
  }

  async typeText(text: string, delayMs: number): Promise<{ injected: boolean; method: string }> {
    if (!text) return { injected: false, method: "empty" };
    if (!this.connected) {
      return { injected: false, method: "not_connected (start openscribe-inputd)" };
    }

    const done = this.awaitWaiter(
      this.pendingTypeResolves,
      Math.max(1500, text.length * (delayMs + 5) + 500),
    );
    this.sendJson({
      type: "type_text",
      text,
      delay_us: Math.max(0, Math.round(delayMs * 1000)),
    });

    await done;
    return { injected: true, method: "uinput" };
  }

  private awaitWaiter(list: Array<() => void>, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = list.indexOf(finish);
        if (idx >= 0) list.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      list.push(finish);
    });
  }

  private flushWaiters(list: Array<() => void>): void {
    while (list.length > 0) list.shift()?.();
  }

  private setConnected(val: boolean): void {
    const changed = this.connected !== val;
    this.connected = val;
    if (!val) {
      this.grabbedNames = [];
      this.deniedNames = [];
      this.flushWaiters(this.pendingTypeResolves);
    }
    if (changed) this.onConnectionChange?.(this.getStatus());
  }

  private sendJson(obj: Record<string, unknown>): void {
    if (!this.socket || !this.connected) return;
    try {
      this.socket.write(JSON.stringify(obj) + "\n");
    } catch {
      this.scheduleReconnect();
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connected || this.connecting) return;
    this.connecting = true;
    const onDisconnect = () => {
      this.socket = null;
      this.connecting = false;
      this.setConnected(false);
      this.flushWaiters(this.pendingHelloResolves);
      this.scheduleReconnect();
    };
    try {
      await Bun.connect({
        unix: this.socketPath,
        socket: {
          open: (s) => {
            this.socket = s;
            this.connecting = false;
            this.reconnectDelayMs = 150;
            this.parser.reset();
            this.setConnected(true);
            this.updateBinding(this.currentBinding);
            if (this.grabEscape) this.sendJson({ type: "set_grab_escape", enabled: true });
          },
          data: (_s, data) => this.parser.push(data),
          close: onDisconnect,
          error: onDisconnect,
        },
      });
    } catch {
      onDisconnect();
    }
  }

  private handleMessage(line: string): void {
    try {
      const msg = JSON.parse(line) as {
        type?: string;
        grabbed_names?: string[];
        denied_names?: string[];
      };
      switch (msg.type) {
        case "hello":
          this.grabbedNames = Array.isArray(msg.grabbed_names) ? msg.grabbed_names : [];
          this.deniedNames = Array.isArray(msg.denied_names) ? msg.denied_names : [];
          this.onConnectionChange?.(this.getStatus());
          this.flushWaiters(this.pendingHelloResolves);
          break;
        case "trigger_down":
        case "trigger_up":
        case "stop_key":
          this.onEvent?.({ type: msg.type });
          break;
        case "typed_ok":
          this.pendingTypeResolves.shift()?.();
          break;
      }
    } catch {}
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(2000, this.reconnectDelayMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }
}
