import {
  SUPPORTED_LANGUAGES,
  isActiveDictationState,
  type AudioDevice,
  type CommitStrategy,
  type DictationOptions,
  type DictationState,
  type LogEntry,
  type OpenScribeConfig,
  type SecretSource,
  type SetupStatus,
  type SpeakerMode,
  type StateBroadcast,
  type StateSnapshot,
} from "../core/types.ts";
import { TranscriptBuffer } from "./transcript-buffer.ts";

const token = new URLSearchParams(location.search).get("token") ?? "";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Top-level consts let Bun's minifier mangle every DOM ref to 1 byte.
const statusDot = $<HTMLSpanElement>("status-dot");
const pauseBtn = $<HTMLButtonElement>("pause-btn");
const rmsBar = $<HTMLDivElement>("rms-bar");
const transcriptWrap = $<HTMLDivElement>("transcript-wrap");
const transcriptBackdrop = $<HTMLDivElement>("transcript-backdrop");
const transcriptBox = $<HTMLTextAreaElement>("transcript-box");
const latencyText = $<HTMLSpanElement>("latency-text");
const copyTextBtn = $<HTMLButtonElement>("copy-text-btn");
const clearTextBtn = $<HTMLButtonElement>("clear-text-btn");
const pttBtn = $<HTMLButtonElement>("ptt-btn");
const handsfreeBtn = $<HTMLButtonElement>("handsfree-btn");
const apiKeyInput = $<HTMLInputElement>("api-key-input");
const saveKeyBtn = $<HTMLButtonElement>("save-key-btn");
const clearKeyBtn = $<HTMLButtonElement>("clear-key-btn");
const micSelect = $<HTMLSelectElement>("mic-select");
const refreshMicsBtn = $<HTMLButtonElement>("refresh-mics-btn");
const langSelect = $<HTMLSelectElement>("lang-select");
const secondaryLangSelect = $<HTMLSelectElement>("secondary-lang-select");
const multilangCheck = $<HTMLInputElement>("multilang-check");
const modSelect = $<HTMLSelectElement>("mod-select");
const keyInput = $<HTMLInputElement>("key-input");
const stopKeyInput = $<HTMLInputElement>("stop-key-input");
const holdThresholdSlider = $<HTMLInputElement>("hold-threshold-slider");
const holdThresholdValue = $<HTMLSpanElement>("hold-threshold-value");
const inputSetupStatus = $<HTMLSpanElement>("input-setup-status");
const inputSetupBtn = $<HTMLButtonElement>("input-setup-btn");
const osdSetupRow = $<HTMLDivElement>("osd-setup-row");
const osdSetupStatus = $<HTMLSpanElement>("osd-setup-status");
const osdSetupBtn = $<HTMLButtonElement>("osd-setup-btn");
const autostartCheck = $<HTMLInputElement>("autostart-check");
const setupMsg = $<HTMLParagraphElement>("setup-msg");
const modelInput = $<HTMLInputElement>("model-input");
const trailingSpaceCheck = $<HTMLInputElement>("trailing-space-check");
const logList = $<HTMLDivElement>("log-list");
const appVersion = $<HTMLSpanElement>("app-version");
const repoLink = $<HTMLAnchorElement>("repo-link");

const DOT_STATE: Record<DictationState, string> = {
  idle: "idle",
  ptt_recording: "ptt",
  handsfree_recording: "handsfree",
  committing: "committing",
  paused: "paused",
};

const SECRET_LABELS: Record<SecretSource, string> = {
  env: "ENV",
  keyring: "Keyring",
  dotfile: "File",
  none: "",
};

const LANG_ENTRIES: Array<[string, string]> = SUPPORTED_LANGUAGES.map((l) => [l.code, l.label]);
const supportsFieldSizing =
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

const buffer = new TranscriptBuffer();
let lastState: StateSnapshot | null = null;
let currentSetup: SetupStatus | null = null;
let cachedDevices: AudioDevice[] | null = null;
let lastCommittedSeq = 0;
let wasActive = false;
let wasReadOnlyMode = false;
let lastRoSettled = "";
let lastRoUnsettled = "";
let lastSecretKey = "";
let lastInputdKey = "";
let pttPointerHeld = false;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
let activeWs: WebSocket | null = null;
let lastBootErr = "";

const setText = (node: HTMLElement, v: string) => { if (node.textContent !== v) node.textContent = v; };
const setClass = (node: HTMLElement, v: string) => { if (node.className !== v) node.className = v; };
const setRms = (level: number) => { rmsBar.style.width = `${Math.round(level * 100)}%`; };
const formatHoldThreshold = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);
const isNearBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= 16;
const scrollToBottom = (el: HTMLElement) => {
  if (el.clientHeight > 0 && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight - el.clientHeight;
};

function createSegmented<T extends string>(
  id: string,
  initial: T,
  onSelect: (value: T) => void,
  onRender?: (value: T) => void,
) {
  const btns = Array.from($(id).querySelectorAll<HTMLButtonElement>(".seg-btn"));
  let current = initial;
  const set = (value: T) => {
    current = value;
    for (const btn of btns) {
      const selected = btn.dataset.value === value;
      btn.classList.toggle("active", selected);
      btn.setAttribute("aria-checked", String(selected));
    }
    onRender?.(value);
  };
  for (const btn of btns) {
    btn.addEventListener("click", () => {
      const value = btn.dataset.value as T | undefined;
      if (!value || value === current) return;
      set(value);
      onSelect(value);
    });
  }
  return { get: () => current, set };
}

const speakerControl = createSegmented<SpeakerMode>(
  "speaker-mode",
  "only_me",
  (mode) => {
    if (lastState) {
      renderState({
        ...lastState,
        speakerMode: mode,
        ...(mode === "everyone_with_names" ? { lastTranscript: transcriptBox.value } : {}),
      });
    }
    void saveConfigPatch();
  },
  (mode) => {
    const readOnly = mode === "everyone_with_names";
    transcriptBox.readOnly = readOnly;
    transcriptWrap.classList.toggle("readonly", readOnly);
    transcriptBox.title = readOnly ? "Read-only in Everyone + Names mode (speaker names update live)" : "";
  },
);

const commitControl = createSegmented<CommitStrategy>("commit-mode", "turn_prediction", () => void saveConfigPatch());
const fillersControl = createSegmented<"strip" | "verbatim">("fillers-mode", "strip", () => void saveConfigPatch());

function renderHoldThreshold(ms: number): void {
  holdThresholdSlider.value = String(ms || 500);
  setText(holdThresholdValue, formatHoldThreshold(Number(holdThresholdSlider.value) || 500));
}

function renderPttButton(): void {
  const active = pttPointerHeld || lastState?.state === "ptt_recording";
  setText(pttBtn, active ? "Release to end" : "Push to talk");
  setClass(pttBtn, active ? "btn btn-danger" : "btn btn-primary");
  pttBtn.disabled = !active && (lastState?.state === "committing" || Boolean(lastState?.paused));
}

function notifyWindowFocus(focused: boolean): void {
  if (activeWs?.readyState === WebSocket.OPEN) {
    try { activeWs.send(JSON.stringify({ type: "ui_window_focus", focused })); } catch {}
  }
}

function syncBackdropScroll(): void {
  transcriptBackdrop.scrollTop = transcriptBox.scrollTop;
  transcriptBackdrop.scrollLeft = transcriptBox.scrollLeft;
}

function syncTranscriptControls(): void {
  const empty = !transcriptBox.value.trim();
  copyTextBtn.disabled = empty;
  clearTextBtn.disabled = empty;
}

function resizeTranscriptBox(): void {
  if (!supportsFieldSizing) {
    transcriptBox.style.height = "auto";
    transcriptBox.style.height = `${Math.min(160, Math.max(28, transcriptBox.scrollHeight))}px`;
  }
}

function fillSelect(
  sel: HTMLSelectElement,
  empty: [string, string],
  entries: Array<[string, string]>,
  selected: string,
  missing = (v: string) => v,
): void {
  const target = selected || empty[0];
  sel.replaceChildren(new Option(empty[1], empty[0]), ...entries.map(([v, l]) => new Option(l, v)));
  if (target !== empty[0] && !entries.some(([v]) => v === target)) sel.append(new Option(missing(target), target));
  sel.value = target;
}

function populateLanguageSelects(primary: string, secondary: string): void {
  fillSelect(langSelect, ["", "Auto-detect"], LANG_ENTRIES, primary);
  const hasPrimary = Boolean(primary);
  fillSelect(
    secondaryLangSelect,
    ["", hasPrimary ? "Secondary: None" : "Secondary: Auto"],
    LANG_ENTRIES.filter(([c]) => c !== primary).map(([c, l]) => [c, `+ ${l}`]),
    hasPrimary && secondary !== primary ? secondary : "",
    (c) => `+ ${c}`,
  );
  secondaryLangSelect.disabled = !hasPrimary;
}

function syncDictationControls(opts: DictationOptions): void {
  const normSec = opts.language ? opts.secondaryLanguage : "";
  if (opts.speakerMode !== speakerControl.get()) speakerControl.set(opts.speakerMode);
  if (opts.commitStrategy !== commitControl.get()) commitControl.set(opts.commitStrategy);
  const fillerVal = opts.noVerbatim ? "strip" : "verbatim";
  if (fillerVal !== fillersControl.get()) fillersControl.set(fillerVal);
  if (langSelect.options.length === 0 || langSelect.value !== opts.language || secondaryLangSelect.value !== normSec) {
    populateLanguageSelects(opts.language, opts.secondaryLanguage);
  }
  if (multilangCheck.checked !== opts.multilangMode) multilangCheck.checked = opts.multilangMode;
}

function renderBackdrop(before: string, unsettled: string, after: string): void {
  if (!unsettled) {
    if (transcriptWrap.classList.contains("has-unsettled")) {
      transcriptWrap.classList.remove("has-unsettled");
      transcriptBackdrop.replaceChildren();
    }
    return;
  }
  transcriptWrap.classList.add("has-unsettled");
  const span = document.createElement("span");
  span.className = "unsettled";
  span.textContent = unsettled;
  const nodes: Array<string | Node> = [];
  if (before) nodes.push(before);
  nodes.push(span);
  if (after) nodes.push(after);
  if ((before + unsettled + after).endsWith("\n")) nodes.push("\u200b");
  transcriptBackdrop.replaceChildren(...nodes);
}

function renderReadOnlyTranscript(settled: string, unsettled: string): void {
  if (wasReadOnlyMode && settled === lastRoSettled && unsettled === lastRoUnsettled) return;
  lastRoSettled = settled;
  lastRoUnsettled = unsettled;
  const nearBottom = isNearBottom(transcriptBox);
  const full = settled + unsettled;
  if (transcriptBox.value !== full) transcriptBox.value = full;
  renderBackdrop(settled, unsettled, "");
  resizeTranscriptBox();
  if (nearBottom) scrollToBottom(transcriptBox);
  syncBackdropScroll();
  syncTranscriptControls();
}

function renderTranscriptVisual(nextSel?: { start: number; end: number }): void {
  const isFocused = document.activeElement === transcriptBox;
  if (transcriptBox.value !== buffer.text) {
    transcriptBox.value = buffer.text;
    if (isFocused && nextSel) transcriptBox.setSelectionRange(nextSel.start, nextSel.end);
  }
  if (buffer.hasUnsettled) {
    const { before, unsettled, after } = buffer.getParts();
    renderBackdrop(before, unsettled, after);
  } else {
    renderBackdrop("", "", "");
  }
  resizeTranscriptBox();
  syncBackdropScroll();
  syncTranscriptControls();
}

async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (token) headers.set("X-OpenScribe-Token", token);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const resp = await fetch(path, { ...init, headers });
  if (!resp.ok) {
    const raw = await resp.text();
    let msg = raw;
    try { msg = (JSON.parse(raw) as { error?: string }).error || raw; } catch {}
    throw new Error(msg);
  }
  return (await resp.json()) as T;
}

const postAction = (action: string) => api(`/api/v1/action/${action}`, { method: "POST" });

function showSetupNotice(text: string, isError = false): void {
  setupMsg.textContent = text;
  setupMsg.className = isError ? "setup-msg error" : "setup-msg";
  setupMsg.hidden = !text;
}

function renderStatusRow(statusEl: HTMLElement, btn: HTMLButtonElement, text: string, cls: string, installed: boolean): void {
  setText(statusEl, text);
  setClass(statusEl, cls);
  setText(btn, installed ? "Uninstall" : "Install");
}

function renderSetup(setup: SetupStatus): void {
  currentSetup = setup;
  const { inputAccess: inp, gnomeOsd: osd } = setup;

  const partial = `${inp.grabbedCount} active, ${inp.deniedCount} locked`;
  const [inpText, inpCls]: [string, string] = inp.installed
    ? inp.needsRelogin ? ["Re-login required", "warn"]
    : inp.deniedCount === 0 ? [`All active (${inp.grabbedCount})`, "ok"]
    : [partial, "warn"]
    : inp.grabbedCount > 0 ? [partial, inp.deniedCount > 0 ? "warn" : "muted"]
    : ["Not installed", inp.deniedCount > 0 ? "warn" : "muted"];
  renderStatusRow(inputSetupStatus, inputSetupBtn, inpText, inpCls, inp.installed);
  inputSetupStatus.title = [
    inp.grabbedNames.length && `Grabbed: ${inp.grabbedNames.join(", ")}`,
    inp.deniedNames.length && `Locked: ${inp.deniedNames.join(", ")}`,
    inp.needsRelogin && "Log out and back in so keyboard permissions take effect.",
  ].filter(Boolean).join("\n");

  osdSetupRow.hidden = !osd.supported;
  if (osd.supported) {
    const [text, cls]: [string, string] = !osd.installed
      ? ["Not installed", "muted"]
      : osd.enabled ? ["Active", "ok"]
      : osd.needsRelogin ? ["Re-login required", "warn"]
      : ["Installed (disabled)", "warn"];
    renderStatusRow(osdSetupStatus, osdSetupBtn, text, cls, osd.installed);
  }

  autostartCheck.checked = Boolean(setup.autostart.enabled);
  setText(appVersion, setup.app.version);
  appVersion.title = `OpenScribe ${setup.app.version}`;
  if (repoLink.href !== setup.app.repoUrl) repoLink.href = setup.app.repoUrl;
}

function renderSecretStatus(sec: StateSnapshot["secretStatus"]): void {
  const key = `${sec.configured}|${sec.source}|${sec.keyringAvailable}|${sec.warning ?? ""}`;
  if (key === lastSecretKey) return;
  lastSecretKey = key;
  if (sec.configured) {
    const label = SECRET_LABELS[sec.source];
    apiKeyInput.placeholder = `Saved in ${label}`;
    apiKeyInput.classList.toggle("has-key", sec.source !== "dotfile");
    apiKeyInput.classList.toggle("has-key-warn", sec.source === "dotfile");
    apiKeyInput.title = sec.warning ?? `API key stored in ${label}. Enter a new key to replace.`;
    clearKeyBtn.disabled = sec.source === "env";
    clearKeyBtn.title = sec.source === "env" ? "Controlled by ELEVENLABS_API_KEY env var" : "Remove saved API key";
    return;
  }
  apiKeyInput.placeholder = "Enter ElevenLabs API key";
  apiKeyInput.classList.remove("has-key", "has-key-warn");
  apiKeyInput.title = sec.keyringAvailable
    ? "Will save to GNOME Keyring (libsecret)"
    : "Will save to ~/.config/openscribe/secrets.json (0600)";
  clearKeyBtn.disabled = true;
  clearKeyBtn.title = "No saved API key";
}

function renderState(raw: StateBroadcast): void {
  const snap: StateSnapshot =
    raw.lastTranscript !== undefined
      ? (raw as StateSnapshot)
      : { ...raw, lastTranscript: lastState?.lastTranscript ?? "" };
  const inputdKey = `${snap.inputd.connected}|${snap.inputd.grabbedNames.length}|${snap.inputd.deniedNames.length}`;
  const inputdChanged = lastInputdKey !== "" && lastInputdKey !== inputdKey;
  lastInputdKey = inputdKey;
  lastState = snap;
  syncDictationControls(snap);
  if (snap.activeDeviceId && cachedDevices && micSelect.value !== snap.activeDeviceId) {
    renderMicOptions(snap.activeDeviceId);
    if (snap.activeDeviceId !== "default" && !cachedDevices.some((d) => d.id === snap.activeDeviceId)) {
      void loadDevices().catch(() => {});
    }
  }

  const active = isActiveDictationState(snap.state);
  setClass(statusDot, `dot ${snap.paused ? "paused" : DOT_STATE[snap.state]}`);
  renderPttButton();
  setText(pauseBtn, snap.paused ? "Resume" : "Pause");

  const isHandsFree = snap.state === "handsfree_recording";
  const isCommitting = snap.state === "committing";
  setText(handsfreeBtn, isHandsFree ? "Stop" : isCommitting ? "Flushing..." : "Hands-Free");
  setClass(handsfreeBtn, isHandsFree ? "btn btn-danger" : "btn");
  handsfreeBtn.disabled = isCommitting || snap.paused;
  setRms(snap.rmsLevel);

  const latencyMs = snap.metrics.endToFinalMs;
  setText(latencyText, latencyMs !== null ? `Latency: ${latencyMs} ms` : "");
  const nextTitle =
    latencyMs !== null
      ? `End of listening to final transcript${snap.metrics.connectMs !== null ? ` (connect: ${snap.metrics.connectMs} ms)` : ""}`
      : "";
  if (latencyText.title !== nextTitle) latencyText.title = nextTitle;

  if (speakerControl.get() === "everyone_with_names") {
    lastCommittedSeq = snap.lastCommitted?.seq ?? lastCommittedSeq;
    renderReadOnlyTranscript(snap.lastTranscript || "", active ? snap.interimText || "" : "");
    wasActive = active;
    wasReadOnlyMode = true;
  } else {
    if (wasReadOnlyMode) {
      buffer.reset(transcriptBox.value);
      lastCommittedSeq = snap.lastCommitted?.seq ?? lastCommittedSeq;
      wasReadOnlyMode = false;
    }

    const isFocused = document.activeElement === transcriptBox;
    let sel = isFocused ? { start: transcriptBox.selectionStart, end: transcriptBox.selectionEnd } : undefined;
    let changed = false;

    if (active && !wasActive) buffer.anchorAt(isFocused ? transcriptBox.selectionStart : buffer.text.length);
    if (snap.lastCommitted && snap.lastCommitted.seq > lastCommittedSeq) {
      lastCommittedSeq = snap.lastCommitted.seq;
      sel = buffer.commitSegment(snap.lastCommitted.text, sel);
      changed = true;
    }
    if (active) {
      const prevText = buffer.text;
      const prevEnd = buffer.unsettledEnd;
      sel = buffer.setUnsettled(snap.interimText, sel);
      if (buffer.text !== prevText || buffer.unsettledEnd !== prevEnd) changed = true;
    } else if (wasActive || buffer.hasUnsettled) {
      sel = buffer.clearUnsettled(sel);
      changed = true;
    }

    wasActive = active;
    if (changed) renderTranscriptVisual(sel);
    else syncTranscriptControls();
  }

  renderSecretStatus(snap.secretStatus);
  if (inputdChanged) void api<SetupStatus>("/api/v1/setup").then(renderSetup);
}

function renderConfig(cfg: OpenScribeConfig): void {
  syncDictationControls({
    speakerMode: cfg.elevenlabs.speakerMode ?? "only_me",
    language: cfg.elevenlabs.language ?? "en",
    secondaryLanguage: cfg.elevenlabs.secondaryLanguage ?? "",
    multilangMode: Boolean(cfg.elevenlabs.multilangMode),
    commitStrategy: cfg.elevenlabs.commitStrategy || "turn_prediction",
    noVerbatim: cfg.elevenlabs.noVerbatim ?? true,
  });
  modelInput.value = cfg.elevenlabs.modelId;
  trailingSpaceCheck.checked = cfg.input.appendTrailingSpace !== false;
  modSelect.value = cfg.hotkey.modifier;
  keyInput.value = cfg.hotkey.key;
  stopKeyInput.value = cfg.hotkey.stopKey;
  renderHoldThreshold(cfg.hotkey.holdThresholdMs ?? 500);
  const mod = cfg.hotkey.modifier || "super";
  transcriptBox.placeholder = `Press ${mod[0]!.toUpperCase()}${mod.slice(1)}+${(cfg.hotkey.key || "v").toUpperCase()} to dictate (hold for push-to-talk)`;
}

function appendLog(entry: LogEntry): void {
  const { scrollX, scrollY } = window;
  const nearBottom = isNearBottom(logList);
  const row = document.createElement("div");
  row.className = `log-item ${entry.level}`;
  row.textContent = `[${new Date(entry.ts).toLocaleTimeString([], { hour12: false })}] ${entry.message}`;
  logList.append(row);
  while (logList.children.length > 40) logList.firstChild?.remove();
  if (nearBottom) scrollToBottom(logList);
  if (window.scrollY !== scrollY || window.scrollX !== scrollX) window.scrollTo(scrollX, scrollY);
}

function renderMicOptions(selectedId: string): void {
  fillSelect(
    micSelect,
    ["default", "System Default"],
    (cachedDevices ?? []).map((d) => [d.id, d.isDefault ? `${d.label} (Default)` : d.label]),
    selectedId,
    (id) => `${id} (disconnected)`,
  );
}

async function loadDevices(): Promise<void> {
  const { devices } = await api<{ devices: AudioDevice[] }>("/api/v1/devices");
  cachedDevices = devices;
  renderMicOptions(lastState?.activeDeviceId || "default");
}

async function saveConfigPatch(): Promise<void> {
  const primaryLang = langSelect.value;
  const secondaryLang = primaryLang && secondaryLangSelect.value !== primaryLang ? secondaryLangSelect.value : "";
  renderConfig(
    await api<OpenScribeConfig>("/api/v1/config", {
      method: "PATCH",
      body: JSON.stringify({
        audio: { deviceId: micSelect.value || lastState?.activeDeviceId || "default" },
        elevenlabs: {
          modelId: modelInput.value.trim() || "scribe_v3_live",
          language: primaryLang,
          secondaryLanguage: secondaryLang,
          multilangMode: multilangCheck.checked,
          speakerMode: speakerControl.get(),
          commitStrategy: commitControl.get(),
          noVerbatim: fillersControl.get() === "strip",
        },
        hotkey: {
          modifier: modSelect.value,
          key: keyInput.value.trim().toLowerCase() || "v",
          stopKey: stopKeyInput.value.trim().toLowerCase() || "escape",
          holdThresholdMs: Number(holdThresholdSlider.value) || 500,
        },
        input: {
          appendTrailingSpace: trailingSpaceCheck.checked,
        },
      }),
    }),
  );
}

async function postSetup(path: string): Promise<void> {
  showSetupNotice("");
  const res = await api<{ message: string; status: SetupStatus }>(`/api/v1/setup/${path}`, { method: "POST" });
  renderSetup(res.status);
  showSetupNotice(res.message);
}

async function runSetupAction(btn: HTMLButtonElement, target: "input-access" | "gnome-osd", installed: boolean): Promise<void> {
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = installed ? "Removing..." : "Installing...";
  try {
    await postSetup(`${target}/${installed ? "uninstall" : "install"}`);
  } catch (err) {
    btn.textContent = orig;
    showSetupNotice(err instanceof Error ? err.message : String(err), true);
  } finally {
    btn.disabled = false;
  }
}

transcriptBox.addEventListener("beforeinput", (ev) => {
  if (
    transcriptBox.readOnly ||
    buffer.isEditBlocked(transcriptBox.selectionStart, transcriptBox.selectionEnd, ev.inputType || "")
  ) {
    ev.preventDefault();
  }
});
transcriptBox.addEventListener("input", () => {
  if (transcriptBox.readOnly) return;
  buffer.applyUserEdit(transcriptBox.value, transcriptBox.selectionStart);
  renderTranscriptVisual();
});
transcriptBox.addEventListener("scroll", syncBackdropScroll);

window.addEventListener("focus", () => notifyWindowFocus(true));
window.addEventListener("blur", () => notifyWindowFocus(false));
document.addEventListener("visibilitychange", () => notifyWindowFocus(!document.hidden && document.hasFocus()));

copyTextBtn.addEventListener("click", async () => {
  const text = transcriptBox.value;
  if (!text) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    transcriptBox.focus();
    transcriptBox.select();
    copied = document.execCommand("copy");
  }
  if (copied) {
    if (copyResetTimer) clearTimeout(copyResetTimer);
    copyTextBtn.textContent = "Copied";
    copyResetTimer = setTimeout(() => { copyTextBtn.textContent = "Copy"; copyResetTimer = null; }, 1200);
  }
});

clearTextBtn.addEventListener("click", () => {
  buffer.reset("");
  if (speakerControl.get() === "everyone_with_names") renderReadOnlyTranscript("", "");
  else renderTranscriptVisual();
  void postAction("clear-transcript");
});

pttBtn.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0 || pttBtn.disabled) return;
  ev.preventDefault();
  pttPointerHeld = true;
  renderPttButton();
  try { pttBtn.setPointerCapture(ev.pointerId); } catch {}
  void postAction("ptt-start");
});
const releasePtt = (ev: PointerEvent) => {
  if (!pttPointerHeld) return;
  pttPointerHeld = false;
  try { if (pttBtn.hasPointerCapture(ev.pointerId)) pttBtn.releasePointerCapture(ev.pointerId); } catch {}
  renderPttButton();
  void postAction("ptt-end");
};
pttBtn.addEventListener("pointerup", releasePtt);
pttBtn.addEventListener("pointercancel", releasePtt);

handsfreeBtn.addEventListener("click", () => {
  handsfreeBtn.blur();
  void postAction(lastState?.state === "handsfree_recording" ? "handsfree-stop" : "handsfree-start");
});
pauseBtn.addEventListener("click", () => { pauseBtn.blur(); void postAction("toggle-pause"); });
refreshMicsBtn.addEventListener("click", () => void loadDevices().catch(() => {}));
inputSetupBtn.addEventListener("click", () =>
  void runSetupAction(inputSetupBtn, "input-access", Boolean(currentSetup?.inputAccess.installed)),
);
osdSetupBtn.addEventListener("click", () =>
  void runSetupAction(osdSetupBtn, "gnome-osd", Boolean(currentSetup?.gnomeOsd.installed)),
);
autostartCheck.addEventListener("change", async () => {
  const enable = autostartCheck.checked;
  autostartCheck.disabled = true;
  try {
    await postSetup(`autostart/${enable ? "enable" : "disable"}`);
  } catch (err) {
    autostartCheck.checked = !enable;
    showSetupNotice(err instanceof Error ? err.message : String(err), true);
  } finally {
    autostartCheck.disabled = false;
  }
});

holdThresholdSlider.addEventListener("input", () => {
  setText(holdThresholdValue, formatHoldThreshold(Number(holdThresholdSlider.value) || 500));
});

langSelect.addEventListener("change", () => {
  populateLanguageSelects(langSelect.value, secondaryLangSelect.value);
  void saveConfigPatch();
});
for (const input of [micSelect, secondaryLangSelect, multilangCheck, modSelect, keyInput, stopKeyInput, holdThresholdSlider, modelInput, trailingSpaceCheck]) {
  input.addEventListener("change", () => void saveConfigPatch());
}

saveKeyBtn.addEventListener("click", async () => {
  const apiKey = apiKeyInput.value.trim();
  if (!apiKey) return;
  await api("/api/v1/secrets/elevenlabs", { method: "PUT", body: JSON.stringify({ apiKey }) });
  apiKeyInput.value = "";
});
clearKeyBtn.addEventListener("click", () => void api("/api/v1/secrets/elevenlabs", { method: "DELETE" }));

function connectWs(): void {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
  activeWs = ws;
  ws.onopen = () => notifyWindowFocus(document.hasFocus());
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data)) as { type: string; data?: unknown; level?: number };
      if (msg.type === "rms" && typeof msg.level === "number") setRms(msg.level);
      else if (msg.type === "state") renderState(msg.data as StateBroadcast);
      else if (msg.type === "log") appendLog(msg.data as LogEntry);
    } catch {}
  };
  ws.onclose = () => {
    if (activeWs === ws) activeWs = null;
    setTimeout(connectWs, 1000);
  };
}

async function boot(): Promise<void> {
  try {
    const [cfg, state, logs, setup, devRes] = await Promise.all([
      api<OpenScribeConfig>("/api/v1/config"),
      api<StateSnapshot>("/api/v1/state"),
      api<{ logs: LogEntry[] }>("/api/v1/logs"),
      api<SetupStatus>("/api/v1/setup"),
      api<{ devices: AudioDevice[] }>("/api/v1/devices").catch(() => ({ devices: [] })),
    ]);
    lastCommittedSeq = state.lastCommitted?.seq ?? 0;
    buffer.reset(state.lastTranscript || "");
    cachedDevices = devRes.devices;
    renderMicOptions(state.activeDeviceId || cfg.audio.deviceId || "default");
    renderTranscriptVisual();
    renderConfig(cfg);
    renderState(state);
    renderSetup(setup);
    logs.logs.forEach(appendLog);
    lastBootErr = "";
    connectWs();
  } catch (err) {
    const msg = `Connecting to daemon... (${err instanceof Error ? err.message : "offline"})`;
    if (msg !== lastBootErr) {
      lastBootErr = msg;
      appendLog({ ts: Date.now(), level: "error", message: msg });
    }
    setTimeout(() => void boot(), 1200);
  }
}

void boot();
