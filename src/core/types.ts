export type DictationState =
  | "idle"
  | "ptt_recording"
  | "double_tap_wait"
  | "handsfree_recording"
  | "committing"
  | "paused";

export function isActiveDictationState(state: DictationState): boolean {
  return (
    state === "ptt_recording" ||
    state === "double_tap_wait" ||
    state === "handsfree_recording" ||
    state === "committing"
  );
}

export type TriggerMode = "ptt" | "handsfree";

export type AudioBackendName = "pipewire" | "pulseaudio" | "alsa";

export type CommitStrategy = "manual" | "turn_prediction" | "vad";

export type SpeakerMode = "only_me" | "everyone" | "everyone_with_names";

export interface LanguageOption {
  code: string;
  label: string;
}

/** Single source of truth for language selectors across Mini UI and System Tray. */
export const SUPPORTED_LANGUAGES: readonly LanguageOption[] = [
  { code: "en", label: "English (en)" },
  { code: "zh", label: "Chinese (zh)" },
  { code: "es", label: "Spanish (es)" },
  { code: "fr", label: "French (fr)" },
  { code: "de", label: "German (de)" },
  { code: "ja", label: "Japanese (ja)" },
  { code: "ko", label: "Korean (ko)" },
  { code: "pt", label: "Portuguese (pt)" },
  { code: "it", label: "Italian (it)" },
  { code: "nl", label: "Dutch (nl)" },
  { code: "pl", label: "Polish (pl)" },
  { code: "ru", label: "Russian (ru)" },
  { code: "ar", label: "Arabic (ar)" },
  { code: "hi", label: "Hindi (hi)" },
  { code: "sv", label: "Swedish (sv)" },
  { code: "tr", label: "Turkish (tr)" },
  { code: "vi", label: "Vietnamese (vi)" },
];

export type SecretSource = "env" | "keyring" | "dotfile" | "none";

export interface AudioDevice {
  /** Stable identifier (PipeWire node.name, PulseAudio source name, or ALSA hw id). */
  id: string;
  /** Human-readable display label (e.g. "Webcam C930e Analog Stereo"). */
  label: string;
  /** Whether this device is currently the OS default input source. */
  isDefault: boolean;
  /** PipeWire/PulseAudio state (e.g. "suspended", "idle", "running"). */
  state?: string;
  backend: AudioBackendName;
}

export interface HotkeyConfig {
  /** Modifier key name (e.g. "super", "ctrl", "alt", "shift"). */
  modifier: "super" | "ctrl" | "alt" | "shift";
  /** Trigger key name (single letter a-z or evdev name like "v", "space", "f8"). */
  key: string;
  /** Key used to stop hands-free listening mode (default: "escape"). */
  stopKey: string;
  /** Hold duration (ms) above which release commits immediately without waiting for double-tap. */
  holdThresholdMs: number;
  /** Max gap (ms) after a short tap to upgrade into hands-free mode on a 2nd press. */
  doubleTapWindowMs: number;
  /** Minimum speech duration (ms) to commit a lone short tap instead of discarding accidental taps. */
  minTapCommitMs: number;
}

export interface AudioConfig {
  backend: "auto" | AudioBackendName;
  /** "default" tracks live OS default source, or specific AudioDevice.id. */
  deviceId: string;
  sampleRate: 16000;
  /** Chunk size sent over WebSocket (ms). Recommended: 60-100 ms. */
  chunkMs: number;
  /** Extra capture tail (ms) after PTT release so the last phoneme is never clipped. */
  trailingTailMs: number;
  /** Max pre-connection buffer duration (ms) while WebSocket handshakes. */
  maxPreBufferMs: number;
}

export interface ElevenLabsConfig {
  modelId: string;
  endpoint: string;
  authMode: "header" | "token";
  pttCommitStrategy: CommitStrategy;
  handsFreeCommitStrategy: CommitStrategy;
  language: string;
  secondaryLanguage: string;
  multilangMode: boolean;
  speakerMode: SpeakerMode;
  noVerbatim: boolean;
  keyterms: string[];
}

export interface InputConfig {
  /** Path to openscribe-inputd Unix socket (auto-resolved from XDG_RUNTIME_DIR when empty). */
  inputdSocket: string;
  /** Per-keystroke delay in ms for uinput typing. */
  typeDelayMs: number;
  /** Append trailing space after each committed utterance for natural continuous dictation. */
  appendTrailingSpace: boolean;
}

export interface OpenScribeConfig {
  hotkey: HotkeyConfig;
  audio: AudioConfig;
  elevenlabs: ElevenLabsConfig;
  input: InputConfig;
  ui: {
    port: number;
    enableTray: boolean;
    showTrayLabel: boolean;
  };
}

export interface SecretStatus {
  configured: boolean;
  source: SecretSource;
  masked: string | null;
  keyringAvailable: boolean;
  warning?: string;
}

export interface DictationMetrics {
  connectMs: number | null;
  flushToCommitMs: number | null;
  /** Wall-clock ms from end of listening (hotkey release / Escape) to arrival of final transcript. */
  endToFinalMs: number | null;
  durationMs: number;
  bytesCaptured: number;
  bytesTransmitted: number;
  chunksSent: number;
}

export interface LogEntry {
  ts: number;
  level: "info" | "warn" | "error";
  message: string;
}

export interface InputdStatus {
  connected: boolean;
  grabbedNames: string[];
  deniedNames: string[];
}

export interface SetupStatus {
  inputAccess: {
    installed: boolean;
    rulePath: string;
    pkexecAvailable: boolean;
    grabbedCount: number;
    deniedCount: number;
    grabbedNames: string[];
    deniedNames: string[];
  };
  gnomeOsd: {
    supported: boolean;
    installed: boolean;
    enabled: boolean;
    needsRelogin: boolean;
  };
  autostart: {
    enabled: boolean;
  };
  app: {
    version: string;
    repoUrl: string;
  };
}

export interface CommittedSegmentEvent {
  seq: number;
  text: string;
}

export interface DictationOptions {
  speakerMode: SpeakerMode;
  language: string;
  secondaryLanguage: string;
  multilangMode: boolean;
  commitStrategy: CommitStrategy;
  noVerbatim: boolean;
}

export type QuickSettingsPatch = Partial<DictationOptions & { deviceId: string }>;

export interface StateSnapshot extends DictationOptions {
  state: DictationState;
  mode: TriggerMode | null;
  paused: boolean;
  rmsLevel: number;
  /** Currently unsettled (uncommitted) live partial words for OSD, tray preview, and UI gray range. */
  interimText: string;
  /** Most recent finalized segment with monotonic sequence number for range-tracked insertion. */
  lastCommitted: CommittedSegmentEvent | null;
  lastTranscript: string;
  lastError: string | null;
  audioBackend: AudioBackendName | "none";
  inputd: InputdStatus;
  secretStatus: SecretStatus;
  metrics: DictationMetrics;
  activeDeviceId: string;
}

/** WebSocket `state` payload; omits `lastTranscript` when unchanged (e.g. interim partials & OSD). */
export type StateBroadcast = Omit<StateSnapshot, "lastTranscript"> & {
  lastTranscript?: string;
};

/** Semantic events sent from any hotkey backend (openscribe-inputd, portal, CLI, UI). */
export type HotkeyInputEvent =
  | { type: "trigger_down"; ts?: number }
  | { type: "trigger_up"; ts?: number }
  | { type: "stop_key"; ts?: number }
  | { type: "cancel"; ts?: number }
  | { type: "handsfree_start"; ts?: number }
  | { type: "handsfree_stop"; ts?: number }
  | { type: "handsfree_toggle"; ts?: number }
  | { type: "pause"; ts?: number }
  | { type: "resume"; ts?: number }
  | { type: "toggle_pause"; ts?: number };

export type StateMachineEffect =
  | { type: "start_session"; mode: TriggerMode }
  | { type: "upgrade_to_handsfree" }
  | { type: "commit_session" }
  | { type: "cancel_session"; reason: string }
  | { type: "set_grab_escape"; enabled: boolean }
  | { type: "schedule_double_tap_timeout"; delayMs: number }
  | { type: "clear_double_tap_timeout" };
