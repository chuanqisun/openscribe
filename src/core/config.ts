import { joinPath, writePrivateFile } from "./paths.ts";
import type { OpenScribeConfig } from "./types.ts";

export function getConfigDir(): string {
  const xdg = Bun.env.XDG_CONFIG_HOME;
  const home = Bun.env.HOME ?? "/tmp";
  return joinPath(xdg && xdg.trim() ? xdg : joinPath(home, ".config"), "openscribe");
}

export function getRuntimeDir(): string {
  const xdg = Bun.env.XDG_RUNTIME_DIR;
  return xdg && xdg.trim() ? xdg : `/tmp/openscribe-${process.getuid?.() ?? 1000}`;
}

export function getConfigPath(): string {
  return joinPath(getConfigDir(), "config.json");
}

export const DEFAULT_CONFIG: OpenScribeConfig = {
  hotkey: {
    modifier: "super",
    key: "v",
    stopKey: "escape",
    holdThresholdMs: 250,
    doubleTapWindowMs: 350,
    minTapCommitMs: 180,
  },
  audio: {
    backend: "auto",
    deviceId: "default",
    sampleRate: 16000,
    chunkMs: 80,
    trailingTailMs: 60,
    maxPreBufferMs: 15000,
  },
  elevenlabs: {
    modelId: "scribe_v3_live",
    endpoint: "api.elevenlabs.io",
    authMode: "header",
    pttCommitStrategy: "turn_prediction",
    handsFreeCommitStrategy: "turn_prediction",
    language: "en",
    speakerLock: false,
    noVerbatim: false,
    keyterms: [],
  },
  input: {
    inputdSocket: "",
    typeDelayMs: 2,
    appendTrailingSpace: false,
  },
  ui: {
    port: 47832,
    enableTray: true,
    showTrayLabel: true,
  },
};

export function mergeConfig(base: OpenScribeConfig, patch: Partial<OpenScribeConfig>): OpenScribeConfig {
  return {
    hotkey: { ...base.hotkey, ...(patch.hotkey ?? {}) },
    audio: { ...base.audio, ...(patch.audio ?? {}) },
    elevenlabs: { ...base.elevenlabs, ...(patch.elevenlabs ?? {}) },
    input: { ...base.input, ...(patch.input ?? {}) },
    ui: { ...base.ui, ...(patch.ui ?? {}) },
  };
}

export async function loadConfig(configPath = getConfigPath()): Promise<OpenScribeConfig> {
  try {
    const raw = await Bun.file(configPath).text();
    const parsed = JSON.parse(raw) as Partial<OpenScribeConfig>;
    return mergeConfig(DEFAULT_CONFIG, parsed);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export async function saveConfig(config: OpenScribeConfig, configPath = getConfigPath()): Promise<void> {
  await writePrivateFile(configPath, JSON.stringify(config, null, 2) + "\n");
}

/** Map friendly key names to Linux evdev keycodes (from linux/input-event-codes.h). */
export const EVDEV_KEYCODES: Record<string, number> = {
  escape: 1,
  esc: 1,
  space: 57,
  tab: 15,
  enter: 28,
  backspace: 14,
  super: 125, // KEY_LEFTMETA
  leftmeta: 125,
  rightmeta: 126,
  ctrl: 29, // KEY_LEFTCTRL
  alt: 56, // KEY_LEFTALT
  shift: 42, // KEY_LEFTSHIFT
  a: 30, b: 48, c: 46, d: 32, e: 18, f: 33, g: 34, h: 35, i: 23, j: 36,
  k: 37, l: 38, m: 50, n: 49, o: 24, p: 25, q: 16, r: 19, s: 31, t: 20,
  u: 22, v: 47, w: 17, x: 45, y: 21, z: 44,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66,
  f9: 67, f10: 68, f11: 87, f12: 88,
};

export function resolveEvdevCode(name: string, fallback: number): number {
  return EVDEV_KEYCODES[name.trim().toLowerCase()] ?? fallback;
}
