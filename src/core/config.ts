import { joinPath, writePrivateFile } from "./paths.ts";
import { getConfigHome } from "./runtime.ts";
import type { CommitStrategy, ElevenLabsConfig, HotkeyConfig, OpenScribeConfig, SpeakerMode } from "./types.ts";

const VALID_SPEAKER_MODES = new Set<SpeakerMode>(["only_me", "everyone", "everyone_with_names"]);
const VALID_COMMIT_STRATEGIES = new Set<CommitStrategy>(["manual", "turn_prediction", "vad"]);

export const HOLD_THRESHOLD_MIN_MS = 100;
export const HOLD_THRESHOLD_MAX_MS = 2000;
export const HOLD_THRESHOLD_STEP_MS = 100;

export function normalizeHoldThresholdMs(value: unknown, fallback = 500): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(HOLD_THRESHOLD_MAX_MS, Math.max(HOLD_THRESHOLD_MIN_MS, value));
  return Math.round(clamped / HOLD_THRESHOLD_STEP_MS) * HOLD_THRESHOLD_STEP_MS;
}

export const isSpeakerMode = (v: unknown): v is SpeakerMode =>
  typeof v === "string" && VALID_SPEAKER_MODES.has(v as SpeakerMode);

export const isCommitStrategy = (v: unknown): v is CommitStrategy =>
  typeof v === "string" && VALID_COMMIT_STRATEGIES.has(v as CommitStrategy);

export const getConfigDir = (): string => joinPath(getConfigHome(), "openscribe");
export const getConfigPath = (): string => joinPath(getConfigDir(), "config.json");

export function getRuntimeDir(): string {
  const xdg = Bun.env.XDG_RUNTIME_DIR;
  return xdg && xdg.trim() ? xdg : `/tmp/openscribe-${process.getuid?.() ?? 1000}`;
}

export const DEFAULT_CONFIG: OpenScribeConfig = {
  hotkey: {
    modifier: "super",
    key: "v",
    stopKey: "escape",
    holdThresholdMs: 500,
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
    commitStrategy: "turn_prediction",
    language: "en",
    secondaryLanguage: "",
    multilangMode: false,
    speakerMode: "only_me",
    noVerbatim: true,
    keyterms: [],
  },
  input: {
    inputdSocket: "",
    typeDelayMs: 2,
    appendTrailingSpace: true,
  },
  ui: {
    port: 47832,
    enableTray: true,
    showTrayLabel: true,
  },
};

type LegacyElevenLabsPatch = Partial<ElevenLabsConfig> & {
  speakerLock?: boolean;
  pttCommitStrategy?: CommitStrategy;
  handsFreeCommitStrategy?: CommitStrategy;
};
type LegacyHotkeyPatch = Partial<HotkeyConfig> & {
  doubleTapWindowMs?: number;
  minTapCommitMs?: number;
};

export function mergeConfig(base: OpenScribeConfig, patch: Partial<OpenScribeConfig>): OpenScribeConfig {
  const { speakerLock, pttCommitStrategy, handsFreeCommitStrategy, ...restEl } =
    (patch.elevenlabs ?? {}) as LegacyElevenLabsPatch;
  const mergedEl: ElevenLabsConfig = { ...base.elevenlabs, ...restEl };

  // Migrate legacy `speakerLock` boolean and dual commit-strategy fields.
  if (!isSpeakerMode(restEl.speakerMode) && typeof speakerLock === "boolean") {
    mergedEl.speakerMode = speakerLock ? "only_me" : "everyone";
  } else if (!isSpeakerMode(mergedEl.speakerMode)) {
    mergedEl.speakerMode = base.elevenlabs.speakerMode;
  }

  const legacyStrategy = handsFreeCommitStrategy ?? pttCommitStrategy;
  if (!isCommitStrategy(restEl.commitStrategy) && isCommitStrategy(legacyStrategy)) {
    mergedEl.commitStrategy = legacyStrategy;
  } else if (!isCommitStrategy(mergedEl.commitStrategy)) {
    mergedEl.commitStrategy = base.elevenlabs.commitStrategy;
  }

  // Normalize language / secondaryLanguage (supporting legacy comma-separated `language: "en, es"`).
  const rawLangs = (mergedEl.language ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  mergedEl.language = rawLangs[0] ?? "";
  const secondary = (mergedEl.secondaryLanguage ?? "").trim() || rawLangs.slice(1).join(", ");
  const secondaryList = secondary.split(",").map((s) => s.trim()).filter((s) => s && s !== mergedEl.language);
  mergedEl.secondaryLanguage = mergedEl.language ? [...new Set(secondaryList)].join(", ") : "";
  mergedEl.multilangMode = Boolean(mergedEl.multilangMode);
  if (typeof mergedEl.noVerbatim !== "boolean") mergedEl.noVerbatim = base.elevenlabs.noVerbatim;

  // Normalize hotkey config and migrate legacy double-tap schema (holdThresholdMs=250 -> 500).
  const { doubleTapWindowMs, minTapCommitMs, ...restHk } = (patch.hotkey ?? {}) as LegacyHotkeyPatch;
  const rawThreshold =
    (doubleTapWindowMs !== undefined || minTapCommitMs !== undefined) && restHk.holdThresholdMs === 250
      ? base.hotkey.holdThresholdMs
      : (restHk.holdThresholdMs ?? base.hotkey.holdThresholdMs);
  const mergedHotkey: HotkeyConfig = {
    ...base.hotkey,
    ...restHk,
    holdThresholdMs: normalizeHoldThresholdMs(rawThreshold, base.hotkey.holdThresholdMs),
  };

  const mergedAudio = { ...base.audio, ...(patch.audio ?? {}) };
  mergedAudio.deviceId = (mergedAudio.deviceId ?? "").trim() || "default";

  const mergedInput = { ...base.input, ...(patch.input ?? {}) };
  if (typeof mergedInput.appendTrailingSpace !== "boolean") {
    mergedInput.appendTrailingSpace = base.input.appendTrailingSpace;
  }

  return {
    hotkey: mergedHotkey,
    audio: mergedAudio,
    elevenlabs: mergedEl,
    input: mergedInput,
    ui: { ...base.ui, ...(patch.ui ?? {}) },
  };
}

export async function loadConfig(configPath = getConfigPath()): Promise<OpenScribeConfig> {
  try {
    return mergeConfig(DEFAULT_CONFIG, JSON.parse(await Bun.file(configPath).text()) as Partial<OpenScribeConfig>);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export async function saveConfig(config: OpenScribeConfig, configPath = getConfigPath()): Promise<void> {
  await writePrivateFile(configPath, JSON.stringify(config, null, 2) + "\n");
}

/** Map friendly key names to Linux evdev keycodes (from linux/input-event-codes.h). */
export const EVDEV_KEYCODES: Record<string, number> = {
  escape: 1, esc: 1, space: 57, tab: 15, enter: 28, backspace: 14,
  super: 125, leftmeta: 125, rightmeta: 126, ctrl: 29, alt: 56, shift: 42,
  a: 30, b: 48, c: 46, d: 32, e: 18, f: 33, g: 34, h: 35, i: 23, j: 36,
  k: 37, l: 38, m: 50, n: 49, o: 24, p: 25, q: 16, r: 19, s: 31, t: 20,
  u: 22, v: 47, w: 17, x: 45, y: 21, z: 44,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66,
  f9: 67, f10: 68, f11: 87, f12: 88,
};

export const resolveEvdevCode = (name: string, fallback: number): number =>
  EVDEV_KEYCODES[name.trim().toLowerCase()] ?? fallback;
