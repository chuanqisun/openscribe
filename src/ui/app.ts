import {
  SUPPORTED_LANGUAGES,
  isActiveDictationState,
  type AudioDevice,
  type CommitStrategy,
  type DictationState,
  type LogEntry,
  type OpenScribeConfig,
  type SecretSource,
  type SetupStatus,
  type SpeakerMode,
  type StateSnapshot,
} from "../core/types.ts";
import { TranscriptBuffer } from "./transcript-buffer.ts";

const token = new URLSearchParams(location.search).get("token") ?? "";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Top-level consts (rather than an object map) let Bun's minifier mangle every DOM ref to 1 byte.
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
const speakerModeGroup = $<HTMLDivElement>("speaker-mode");
const speakerModeBtns = Array.from(speakerModeGroup.querySelectorAll<HTMLButtonElement>(".seg-btn"));
const commitModeGroup = $<HTMLDivElement>("commit-mode");
const commitModeBtns = Array.from(commitModeGroup.querySelectorAll<HTMLButtonElement>(".seg-btn"));
const modSelect = $<HTMLSelectElement>("mod-select");
const keyInput = $<HTMLInputElement>("key-input");
const stopKeyInput = $<HTMLInputElement>("stop-key-input");
const inputSetupStatus = $<HTMLSpanElement>("input-setup-status");
const inputSetupBtn = $<HTMLButtonElement>("input-setup-btn");
const osdSetupRow = $<HTMLDivElement>("osd-setup-row");
const osdSetupStatus = $<HTMLSpanElement>("osd-setup-status");
const osdSetupBtn = $<HTMLButtonElement>("osd-setup-btn");
const autostartCheck = $<HTMLInputElement>("autostart-check");
const setupMsg = $<HTMLParagraphElement>("setup-msg");
const modelInput = $<HTMLInputElement>("model-input");
const noVerbatimCheck = $<HTMLInputElement>("noverbatim-check");
const logList = $<HTMLDivElement>("log-list");
const appVersion = $<HTMLSpanElement>("app-version");
const repoLink = $<HTMLAnchorElement>("repo-link");

const DOT_CLASS: Record<DictationState, string> = {
  idle: "dot idle",
  ptt_recording: "dot ptt",
  double_tap_wait: "dot ptt",
  handsfree_recording: "dot handsfree",
  committing: "dot committing",
  paused: "dot paused",
};

const SECRET_LABELS: Record<SecretSource, string> = {
  env: "ENV",
  keyring: "Keyring",
  dotfile: "File",
  none: "",
};

const supportsFieldSizing =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("field-sizing", "content");

const buffer = new TranscriptBuffer();
let currentConfig: OpenScribeConfig | null = null;
let lastState: StateSnapshot | null = null;
let currentSetup: SetupStatus | null = null;
let currentSpeakerMode: SpeakerMode = "everyone";
let currentCommitStrategy: CommitStrategy = "turn_prediction";
let lastCommittedSeq = 0;
let wasActive = false;
let wasReadOnlyMode = false;
let pttPointerHeld = false;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
let activeWs: WebSocket | null = null;
let lastBootErr = "";

const setText = (node: HTMLElement, v: string) => {
  if (node.textContent !== v) node.textContent = v;
};
const setClass = (node: HTMLElement, v: string) => {
  if (node.className !== v) node.className = v;
};
const setRms = (level: number) => {
  rmsBar.style.width = `${Math.round(level * 100)}%`;
};

function renderPttButton(): void {
  const active = pttPointerHeld || lastState?.state === "ptt_recording";
  setText(pttBtn, active ? "Release to end" : "Push to talk");
  setClass(pttBtn, active ? "btn btn-danger" : "btn btn-primary");
}

function notifyWindowFocus(focused: boolean): void {
  if (activeWs?.readyState === WebSocket.OPEN) {
    try {
      activeWs.send(JSON.stringify({ type: "ui_window_focus", focused }));
    } catch {}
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

function renderSpeakerMode(mode: SpeakerMode): void {
  currentSpeakerMode = mode;
  for (const btn of speakerModeBtns) {
    const selected = btn.dataset.mode === mode;
    btn.classList.toggle("active", selected);
    btn.setAttribute("aria-checked", String(selected));
  }
  const readOnly = mode === "everyone_with_names";
  transcriptBox.readOnly = readOnly;
  transcriptWrap.classList.toggle("readonly", readOnly);
  transcriptBox.title = readOnly
    ? "Read-only in Everyone + Names mode (speaker names update live)"
    : "";
}

function renderCommitMode(strategy: CommitStrategy): void {
  currentCommitStrategy = strategy;
  for (const btn of commitModeBtns) {
    const selected = btn.dataset.strategy === strategy;
    btn.classList.toggle("active", selected);
    btn.setAttribute("aria-checked", String(selected));
  }
}

function populateLanguageSelects(primary: string, secondary: string): void {
  langSelect.replaceChildren(new Option("Auto-detect", ""));
  for (const l of SUPPORTED_LANGUAGES) langSelect.append(new Option(l.label, l.code));
  if (primary && !SUPPORTED_LANGUAGES.some((l) => l.code === primary)) {
    langSelect.append(new Option(primary, primary));
  }
  langSelect.value = primary;

  const hasPrimary = Boolean(primary);
  const effectiveSecondary = hasPrimary && secondary !== primary ? secondary : "";
  secondaryLangSelect.replaceChildren(
    new Option(hasPrimary ? "Secondary: None" : "Secondary: Auto", ""),
  );
  for (const l of SUPPORTED_LANGUAGES) {
    if (l.code !== primary) secondaryLangSelect.append(new Option(`+ ${l.label}`, l.code));
  }
  if (
    effectiveSecondary &&
    !SUPPORTED_LANGUAGES.some((l) => l.code === effectiveSecondary)
  ) {
    secondaryLangSelect.append(new Option(`+ ${effectiveSecondary}`, effectiveSecondary));
  }
  secondaryLangSelect.disabled = !hasPrimary;
  secondaryLangSelect.value = effectiveSecondary;
}

function renderBackdrop(before: string, unsettled: string, after: string): void {
  const hasUnsettled = unsettled.length > 0;
  transcriptWrap.classList.toggle("has-unsettled", hasUnsettled);
  if (hasUnsettled) {
    const frag = document.createDocumentFragment();
    if (before) frag.append(document.createTextNode(before));
    const span = document.createElement("span");
    span.className = "unsettled";
    span.textContent = unsettled;
    frag.append(span);
    if (after) frag.append(document.createTextNode(after));
    if ((before + unsettled + after).endsWith("\n")) frag.append(document.createTextNode("\u200b"));
    transcriptBackdrop.replaceChildren(frag);
  } else {
    transcriptBackdrop.replaceChildren();
  }
}

function renderReadOnlyTranscript(settled: string, unsettled: string): void {
  const nearBottom =
    transcriptBox.scrollHeight - transcriptBox.scrollTop - transcriptBox.clientHeight <= 16;
  const full = settled + unsettled;
  if (transcriptBox.value !== full) transcriptBox.value = full;
  renderBackdrop(settled, unsettled, "");
  resizeTranscriptBox();
  if (nearBottom && transcriptBox.scrollHeight > transcriptBox.clientHeight) {
    transcriptBox.scrollTop = transcriptBox.scrollHeight - transcriptBox.clientHeight;
  }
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
    try {
      msg = (JSON.parse(raw) as { error?: string }).error || raw;
    } catch {}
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

function renderSetup(setup: SetupStatus): void {
  currentSetup = setup;
  const { inputAccess: inp, gnomeOsd: osd } = setup;

  const partial = `${inp.grabbedCount} active, ${inp.deniedCount} locked`;
  inputSetupStatus.textContent = inp.installed
    ? inp.deniedCount === 0
      ? `All active (${inp.grabbedCount})`
      : partial
    : inp.grabbedCount > 0
      ? partial
      : "Not installed";
  inputSetupStatus.className =
    inp.installed && inp.deniedCount === 0 ? "ok" : inp.deniedCount > 0 ? "warn" : "muted";
  inputSetupBtn.textContent = inp.installed ? "Uninstall" : "Install";
  inputSetupStatus.title = [
    inp.grabbedNames.length && `Grabbed: ${inp.grabbedNames.join(", ")}`,
    inp.deniedNames.length && `Locked: ${inp.deniedNames.join(", ")}`,
  ]
    .filter(Boolean)
    .join("\n");

  osdSetupRow.hidden = !osd.supported;
  if (osd.supported) {
    const [text, cls] = !osd.installed
      ? ["Not installed", "muted"]
      : osd.enabled
        ? ["Active", "ok"]
        : osd.needsRelogin
          ? ["Relogin to activate", "warn"]
          : ["Installed (disabled)", "warn"];
    osdSetupStatus.textContent = text;
    osdSetupStatus.className = cls;
    osdSetupBtn.textContent = osd.installed ? "Uninstall" : "Install";
  }

  autostartCheck.checked = Boolean(setup.autostart.enabled);
  setText(appVersion, setup.app.version);
  appVersion.title = `OpenScribe ${setup.app.version}`;
  if (repoLink.href !== setup.app.repoUrl) repoLink.href = setup.app.repoUrl;
}

function renderSecretStatus(sec: StateSnapshot["secretStatus"]): void {
  if (sec.configured) {
    const label = SECRET_LABELS[sec.source];
    apiKeyInput.placeholder = `Saved in ${label}`;
    apiKeyInput.classList.toggle("has-key", sec.source !== "dotfile");
    apiKeyInput.classList.toggle("has-key-warn", sec.source === "dotfile");
    apiKeyInput.title = sec.warning ?? `API key stored in ${label}. Enter a new key to replace.`;
    clearKeyBtn.disabled = sec.source === "env";
    clearKeyBtn.title =
      sec.source === "env" ? "Controlled by ELEVENLABS_API_KEY env var" : "Remove saved API key";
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

function renderState(snap: StateSnapshot): void {
  const prevGrabbed = lastState?.inputd.grabbedNames.length;
  lastState = snap;

  if (snap.speakerMode && snap.speakerMode !== currentSpeakerMode) {
    renderSpeakerMode(snap.speakerMode);
    if (currentConfig) currentConfig.elevenlabs.speakerMode = snap.speakerMode;
  }
  if (snap.commitStrategy && snap.commitStrategy !== currentCommitStrategy) {
    renderCommitMode(snap.commitStrategy);
    if (currentConfig) {
      currentConfig.elevenlabs.pttCommitStrategy = snap.commitStrategy;
      currentConfig.elevenlabs.handsFreeCommitStrategy = snap.commitStrategy;
    }
  }
  if (
    typeof snap.language === "string" &&
    typeof snap.secondaryLanguage === "string" &&
    (langSelect.value !== snap.language ||
      secondaryLangSelect.value !== (snap.language ? snap.secondaryLanguage : ""))
  ) {
    populateLanguageSelects(snap.language, snap.secondaryLanguage);
    if (currentConfig) {
      currentConfig.elevenlabs.language = snap.language;
      currentConfig.elevenlabs.secondaryLanguage = snap.secondaryLanguage;
    }
  }
  if (typeof snap.multilangMode === "boolean" && multilangCheck.checked !== snap.multilangMode) {
    multilangCheck.checked = snap.multilangMode;
    if (currentConfig) currentConfig.elevenlabs.multilangMode = snap.multilangMode;
  }
  if (typeof snap.noVerbatim === "boolean" && noVerbatimCheck.checked !== snap.noVerbatim) {
    noVerbatimCheck.checked = snap.noVerbatim;
    if (currentConfig) currentConfig.elevenlabs.noVerbatim = snap.noVerbatim;
  }

  const active = isActiveDictationState(snap.state);
  setClass(statusDot, snap.paused ? "dot paused" : DOT_CLASS[snap.state]);
  renderPttButton();
  setText(pauseBtn, snap.paused ? "Resume" : "Pause");

  const isHandsFree = snap.state === "handsfree_recording";
  const isCommitting = snap.state === "committing";
  setText(handsfreeBtn, isHandsFree ? "Stop" : isCommitting ? "Flushing..." : "Hands-Free");
  setClass(handsfreeBtn, isHandsFree ? "btn btn-danger" : "btn");
  handsfreeBtn.disabled = isCommitting || snap.paused;
  setRms(snap.rmsLevel);

  const mod = currentConfig?.hotkey.modifier ?? "super";
  const key = (currentConfig?.hotkey.key ?? "v").toUpperCase();
  transcriptBox.placeholder = `Hold ${mod[0]!.toUpperCase()}${mod.slice(1)}+${key} to dictate`;

  const latencyMs = snap.metrics.endToFinalMs;
  const nextLatency = latencyMs !== null ? `Latency: ${latencyMs} ms` : "";
  setText(latencyText, nextLatency);
  const nextTitle =
    latencyMs !== null
      ? `End of listening to final transcript${snap.metrics.connectMs !== null ? ` (connect: ${snap.metrics.connectMs} ms)` : ""}`
      : "";
  if (latencyText.title !== nextTitle) latencyText.title = nextTitle;

  const readOnlyMode = currentSpeakerMode === "everyone_with_names";
  if (readOnlyMode) {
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
    let sel = isFocused
      ? { start: transcriptBox.selectionStart, end: transcriptBox.selectionEnd }
      : undefined;
    let changed = false;

    if (active && !wasActive) {
      buffer.anchorAt(isFocused ? transcriptBox.selectionStart : buffer.text.length);
    }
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

  if (prevGrabbed !== undefined && prevGrabbed !== snap.inputd.grabbedNames.length) {
    void api<SetupStatus>("/api/v1/setup").then(renderSetup);
  }
}

function renderConfig(cfg: OpenScribeConfig): void {
  currentConfig = cfg;
  populateLanguageSelects(cfg.elevenlabs.language ?? "en", cfg.elevenlabs.secondaryLanguage ?? "");
  multilangCheck.checked = Boolean(cfg.elevenlabs.multilangMode);
  renderSpeakerMode(cfg.elevenlabs.speakerMode ?? "everyone");
  renderCommitMode(cfg.elevenlabs.handsFreeCommitStrategy || "turn_prediction");
  modelInput.value = cfg.elevenlabs.modelId;
  noVerbatimCheck.checked = cfg.elevenlabs.noVerbatim;
  modSelect.value = cfg.hotkey.modifier;
  keyInput.value = cfg.hotkey.key;
  stopKeyInput.value = cfg.hotkey.stopKey;
  if (lastState) renderState(lastState);
}

function appendLog(entry: LogEntry): void {
  const { scrollX, scrollY } = window;
  const nearBottom = logList.scrollHeight - logList.scrollTop - logList.clientHeight <= 16;
  const row = document.createElement("div");
  row.className = `log-item ${entry.level}`;
  row.textContent = `[${new Date(entry.ts).toLocaleTimeString([], { hour12: false })}] ${entry.message}`;
  logList.append(row);
  while (logList.children.length > 40) logList.firstChild?.remove();
  if (nearBottom && logList.clientHeight > 0 && logList.scrollHeight > logList.clientHeight) {
    logList.scrollTop = logList.scrollHeight - logList.clientHeight;
  }
  if (window.scrollY !== scrollY || window.scrollX !== scrollX) window.scrollTo(scrollX, scrollY);
}

async function loadDevices(): Promise<void> {
  const { devices } = await api<{ devices: AudioDevice[] }>("/api/v1/devices");
  micSelect.replaceChildren(new Option("System Default", "default"));
  for (const d of devices) {
    micSelect.append(new Option(d.isDefault ? `${d.label} (Default)` : d.label, d.id));
  }
  micSelect.value = currentConfig?.audio.deviceId || "default";
}

async function saveConfigPatch(): Promise<void> {
  const primaryLang = langSelect.value;
  const secondaryLang = primaryLang && secondaryLangSelect.value !== primaryLang ? secondaryLangSelect.value : "";
  renderConfig(
    await api<OpenScribeConfig>("/api/v1/config", {
      method: "PATCH",
      body: JSON.stringify({
        audio: { deviceId: micSelect.value },
        elevenlabs: {
          modelId: modelInput.value.trim() || "scribe_v3_live",
          language: primaryLang,
          secondaryLanguage: secondaryLang,
          multilangMode: multilangCheck.checked,
          speakerMode: currentSpeakerMode,
          pttCommitStrategy: currentCommitStrategy,
          handsFreeCommitStrategy: currentCommitStrategy,
          noVerbatim: noVerbatimCheck.checked,
        },
        hotkey: {
          modifier: modSelect.value,
          key: keyInput.value.trim().toLowerCase() || "v",
          stopKey: stopKeyInput.value.trim().toLowerCase() || "escape",
        },
      }),
    }),
  );
}

async function postSetup(path: string): Promise<void> {
  showSetupNotice("");
  const res = await api<{ message: string; status: SetupStatus }>(`/api/v1/setup/${path}`, {
    method: "POST",
  });
  renderSetup(res.status);
  showSetupNotice(res.message);
}

async function runSetupAction(
  btn: HTMLButtonElement,
  target: "input-access" | "gnome-osd",
  installed: boolean,
): Promise<void> {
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
  if (transcriptBox.readOnly) {
    ev.preventDefault();
    return;
  }
  if (
    buffer.isEditBlocked(
      transcriptBox.selectionStart,
      transcriptBox.selectionEnd,
      ev.inputType || "",
    )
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
document.addEventListener("visibilitychange", () =>
  notifyWindowFocus(!document.hidden && document.hasFocus()),
);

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
    copyResetTimer = setTimeout(() => {
      copyTextBtn.textContent = "Copy";
      copyResetTimer = null;
    }, 1200);
  }
});

clearTextBtn.addEventListener("click", () => {
  buffer.reset("");
  if (currentSpeakerMode === "everyone_with_names") renderReadOnlyTranscript("", "");
  else renderTranscriptVisual();
  void postAction("clear-transcript");
});

pttBtn.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  ev.preventDefault();
  pttPointerHeld = true;
  renderPttButton();
  try {
    pttBtn.setPointerCapture(ev.pointerId);
  } catch {}
  void postAction("ptt-start");
});

const releasePtt = (ev: PointerEvent) => {
  if (!pttPointerHeld) return;
  pttPointerHeld = false;
  try {
    if (pttBtn.hasPointerCapture(ev.pointerId)) pttBtn.releasePointerCapture(ev.pointerId);
  } catch {}
  renderPttButton();
  void postAction("ptt-end");
};
pttBtn.addEventListener("pointerup", releasePtt);
pttBtn.addEventListener("pointercancel", releasePtt);

handsfreeBtn.addEventListener("click", () => {
  handsfreeBtn.blur();
  void postAction(lastState?.state === "handsfree_recording" ? "stop" : "handsfree-start");
});
pauseBtn.addEventListener("click", () => {
  pauseBtn.blur();
  void postAction("toggle-pause");
});
refreshMicsBtn.addEventListener("click", () => void loadDevices());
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

for (const btn of speakerModeBtns) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.mode as SpeakerMode | undefined;
    if (!mode || mode === currentSpeakerMode) return;
    renderSpeakerMode(mode);
    if (lastState) renderState({ ...lastState, speakerMode: mode });
    void saveConfigPatch();
  });
}

for (const btn of commitModeBtns) {
  btn.addEventListener("click", () => {
    const strategy = btn.dataset.strategy as CommitStrategy | undefined;
    if (!strategy || strategy === currentCommitStrategy) return;
    renderCommitMode(strategy);
    void saveConfigPatch();
  });
}

langSelect.addEventListener("change", () => {
  populateLanguageSelects(langSelect.value, secondaryLangSelect.value);
  void saveConfigPatch();
});

for (const input of [
  micSelect,
  secondaryLangSelect,
  multilangCheck,
  modSelect,
  keyInput,
  stopKeyInput,
  modelInput,
  noVerbatimCheck,
]) {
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
      else if (msg.type === "state") renderState(msg.data as StateSnapshot);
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
    const [cfg, state, logs, setup] = await Promise.all([
      api<OpenScribeConfig>("/api/v1/config"),
      api<StateSnapshot>("/api/v1/state"),
      api<{ logs: LogEntry[] }>("/api/v1/logs"),
      api<SetupStatus>("/api/v1/setup"),
    ]);
    lastCommittedSeq = state.lastCommitted?.seq ?? 0;
    buffer.reset(state.lastTranscript || "");
    renderTranscriptVisual();
    renderConfig(cfg);
    renderState(state);
    renderSetup(setup);
    logs.logs.forEach(appendLog);
    lastBootErr = "";
    await loadDevices();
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
