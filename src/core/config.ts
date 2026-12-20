import { joinPath, writePrivateFile } from "./paths.ts";
import { getConfigHome } from "./runtime.ts";
import type { CommitStrategy, ElevenLabsConfig, OpenScribeConfig, SpeakerMode } from "./types.ts";

const VALID_SPEAKER_MODES = new Set<SpeakerMode>(["only_me", "everyone", "everyone_with_names"]);
const VALID_COMMIT_STRATEGIES = new Set<CommitStrategy>(["manual", "turn_prediction", "vad"]);

export function isSpeakerMode(value: unknown): value is SpeakerMode {
  return typeof value === "string" && VALID_SPEAKER_MODES.has(value as SpeakerMode);
}

export function isCommitStrategy(value: unknown): value is CommitStrategy {
  return typeof value === "string" && VALID_COMMIT_STRATEGIES.has(value as CommitStrategy);
}

export function getConfigDir(): string {
  return joinPath(getConfigHome(), "openscribe");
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
    secondaryLanguage: "",
    multilangMode: false,
    speakerMode: "everyone",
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
  const rawEl = (patch.elevenlabs ?? {}) as Partial<ElevenLabsConfig> & { speakerLock?: boolean };
  const mergedEl: ElevenLabsConfig & { speakerLock?: boolean } = {
    ...base.elevenlabs,
    ...rawEl,
  };
  // Migrate legacy `speakerLock` boolean from older config.json files cleanly.
  if (!isSpeakerMode(rawEl.speakerMode) && typeof rawEl.speakerLock === "boolean") {
    mergedEl.speakerMode = rawEl.speakerLock ? "only_me" : "everyone";
  } else if (!isSpeakerMode(mergedEl.speakerMode)) {
    mergedEl.speakerMode = base.elevenlabs.speakerMode;
  }
  delete mergedEl.speakerLock;

  // Normalize language / secondaryLanguage (supporting legacy comma-separated `language: "en, es"`).
  const rawLangs = (mergedEl.language ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  mergedEl.language = rawLangs[0] ?? "";
  let secondary = (mergedEl.secondaryLanguage ?? "").trim();
  if (!secondary && rawLangs.length > 1) secondary = rawLangs.slice(1).join(", ");
  const secondaryList = secondary
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== mergedEl.language);
  mergedEl.secondaryLanguage = mergedEl.language ? [...new Set(secondaryList)].join(", ") : "";
  mergedEl.multilangMode = Boolean(mergedEl.multilangMode);
  if (!isCommitStrategy(mergedEl.pttCommitStrategy)) {
    mergedEl.pttCommitStrategy = base.elevenlabs.pttCommitStrategy;
  }
  if (!isCommitStrategy(mergedEl.handsFreeCommitStrategy)) {
    mergedEl.handsFreeCommitStrategy = base.elevenlabs.handsFreeCommitStrategy;
  }

  const mergedAudio = { ...base.audio, ...(patch.audio ?? {}) };
  mergedAudio.deviceId = (mergedAudio.deviceId ?? "").trim() || "default";

  return {
    hotkey: { ...base.hotkey, ...(patch.hotkey ?? {}) },
    audio: mergedAudio,
    elevenlabs: mergedEl,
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
