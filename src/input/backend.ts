import type { HotkeyConfig, HotkeyInputEvent, InputdStatus } from "../core/types.ts";

export interface InputBackend {
  isConnected(): boolean;
  getStatus(): InputdStatus;
  start(onEvent: (event: HotkeyInputEvent) => void): void;
  stop(): void;
  updateBinding(config: HotkeyConfig): void;
  setGrabEscape(enabled: boolean): void;
  rescan(): void;
  typeText(text: string, delayMs: number): Promise<{ injected: boolean; method: string }>;
}
