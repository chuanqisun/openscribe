import { getRuntimeDir, resolveEvdevCode } from "../core/config.ts";
import { joinPath } from "../core/paths.ts";
import type { HotkeyConfig, HotkeyInputEvent, InputdStatus } from "../core/types.ts";
import type { InputBackend } from "./backend.ts";

const utf8Decoder = new TextDecoder();
type BunSocket = Awaited<ReturnType<typeof Bun.connect>>;

export function resolveInputdSocketPath(configured?: string): string {
  if (configured?.trim()) return configured.trim();
  return joinPath(getRuntimeDir(), "openscribe-inputd.sock");
}

/**
 * Connects to `openscribe-inputd` over Unix domain socket (NDJSON) for both:
 * - Global hotkey interception (Super+V, Super+Double-V, dynamic Escape grab)
 * - Unified uinput virtual keyboard text injection
 *
 * Automatically reconnects if `openscribe-inputd` starts or restarts after the daemon.
 */
export class InputdClient implements InputBackend {
  private socketPath: string;
  private socket: BunSocket | null = null;
  private connected = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private rxBuffer = "";
  private onEvent: ((ev: HotkeyInputEvent) => void) | null = null;
  private onConnectionChange?: (status: InputdStatus) => void;
  private currentBinding: HotkeyConfig;
  private grabEscape = false;
  private grabbedNames: string[] = [];
  private deniedNames: string[] = [];
  private pendingTypeResolve: (() => void) | null = null;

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
  }

  isConnected(): boolean {
    return this.connected;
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
    try {
      this.socket?.end();
    } catch {}
    this.socket = null;
    this.setConnected(false);
  }

  updateBinding(config: HotkeyConfig): void {
    this.currentBinding = { ...config };
    if (this.connected) {
      this.sendJson({
        type: "set_binding",
        modifier: resolveEvdevCode(config.modifier, 125),
        key: resolveEvdevCode(config.key, 47),
        stop_key: resolveEvdevCode(config.stopKey, 1),
      });
    }
  }

  setGrabEscape(enabled: boolean): void {
    this.grabEscape = enabled;
    if (this.connected) {
      this.sendJson({ type: "set_grab_escape", enabled });
    }
  }

  rescan(): void {
    if (this.connected) {
      this.sendJson({ type: "rescan" });
    }
  }

  async typeText(text: string, delayMs: number): Promise<{ injected: boolean; method: string }> {
    if (!text) return { injected: false, method: "empty" };
    if (!this.connected) {
      return { injected: false, method: "not_connected (start openscribe-inputd)" };
    }

    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingTypeResolve) {
          this.pendingTypeResolve = null;
          resolve();
        }
      }, Math.max(1500, text.length * (delayMs + 5) + 500));

      this.pendingTypeResolve = () => {
        clearTimeout(timer);
        this.pendingTypeResolve = null;
        resolve();
      };
    });

    this.sendJson({
      type: "type_text",
      text,
      delay_us: Math.max(0, Math.round(delayMs * 1000)),
    });

    await done;
    return { injected: true, method: "uinput" };
  }

  private setConnected(val: boolean): void {
    const changed = this.connected !== val;
    this.connected = val;
    if (!val) {
      this.grabbedNames = [];
      this.deniedNames = [];
    }
    if (changed) {
      this.onConnectionChange?.(this.getStatus());
    }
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
    if (this.stopped) return;
    try {
      const sock = await Bun.connect({
        unix: this.socketPath,
        socket: {
          open: (s) => {
            this.socket = s;
            this.rxBuffer = "";
            this.setConnected(true);
            this.updateBinding(this.currentBinding);
            this.setGrabEscape(this.grabEscape);
          },
          data: (_s, data) => {
            this.rxBuffer += utf8Decoder.decode(data, { stream: true });
            let idx: number;
            while ((idx = this.rxBuffer.indexOf("\n")) !== -1) {
              const line = this.rxBuffer.slice(0, idx).trim();
              this.rxBuffer = this.rxBuffer.slice(idx + 1);
              if (line) this.handleMessage(line);
            }
          },
          close: () => {
            this.socket = null;
            this.setConnected(false);
            this.scheduleReconnect();
          },
          error: () => {
            this.socket = null;
            this.setConnected(false);
            this.scheduleReconnect();
          },
        },
      });
      this.socket = sock;
    } catch {
      this.setConnected(false);
      this.scheduleReconnect();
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
          break;
        case "trigger_down":
          this.onEvent?.({ type: "trigger_down" });
          break;
        case "trigger_up":
          this.onEvent?.({ type: "trigger_up" });
          break;
        case "stop_key":
          this.onEvent?.({ type: "stop_key" });
          break;
        case "typed_ok":
          this.pendingTypeResolve?.();
          break;
      }
    } catch {
      // Ignore malformed line
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, 2000);
  }
}
