import type { HotkeyConfig, HotkeyInputEvent, InputdStatus } from "../core/types.ts";

export interface TextInjectionResult {
  injected: boolean;
  method: string;
}

/** Pluggable OS text-injection backend (e.g. dynamic IBus engine -> uinput fallback). */
export interface TextInjector {
  readonly name: string;
  start?(): void;
  stop?(): void;
  onSessionStart?(): Promise<void> | void;
  onSessionEnd?(): Promise<void> | void;
  injectText(text: string, delayMs: number): Promise<TextInjectionResult>;
}

export interface InputBackend {
  isConnected(): boolean;
  getStatus(): InputdStatus;
  start(onEvent: (event: HotkeyInputEvent) => void): void;
  stop(): void;
  updateBinding(config: HotkeyConfig): void;
  setGrabEscape(enabled: boolean): void;
  rescan(): void;
  typeText(text: string, delayMs: number): Promise<TextInjectionResult>;
}
