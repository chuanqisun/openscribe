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
const speakerModeBtns = Array.from($<HTMLDivElement>("speaker-mode").querySelectorAll<HTMLButtonElement>(".seg-btn"));
const commitModeBtns = Array.from($<HTMLDivElement>("commit-mode").querySelectorAll<HTMLButtonElement>(".seg-btn"));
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
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

const buffer = new TranscriptBuffer();
let lastState: StateSnapshot | null = null;
let currentSetup: SetupStatus | null = null;
let cachedDevices: AudioDevice[] | null = null;
let currentSpeakerMode: SpeakerMode = "everyone";
let currentCommitStrategy: CommitStrategy = "turn_prediction";
let lastCommittedSeq = 0;
let wasActive = false;
let wasReadOnlyMode = false;
let lastRoSettled = "";
let lastRoUnsettled = "";
let lastSecretKey = "";
let pttPointerHeld = false;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
let activeWs: WebSocket | null = null;
let lastBootErr = "";

const setText = (node: HTMLElement, v: string) => { if (node.textContent !== v) node.textContent = v; };
const setClass = (node: HTMLElement, v: string) => { if (node.className !== v) node.className = v; };
const setRms = (level: number) => { rmsBar.style.width = `${Math.round(level * 100)}%`; };

function setRadioGroup(btns: HTMLButtonElement[], key: "mode" | "strategy", value: string): void {
  for (const btn of btns) {
    const selected = btn.dataset[key] === value;
    btn.classList.toggle("active", selected);
    btn.setAttribute("aria-checked", String(selected));
  }
}

function renderPttButton(): void {
  const active = pttPointerHeld || lastState?.state === "ptt_recording";
  setText(pttBtn, active ? "Release to end" : "Push to talk");
  setClass(pttBtn, active ? "btn btn-danger" : "btn btn-primary");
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

function renderSpeakerMode(mode: SpeakerMode): void {
  currentSpeakerMode = mode;
  setRadioGroup(speakerModeBtns, "mode", mode);
  const readOnly = mode === "everyone_with_names";
  transcriptBox.readOnly = readOnly;
  transcriptWrap.classList.toggle("readonly", readOnly);
  transcriptBox.title = readOnly ? "Read-only in Everyone + Names mode (speaker names update live)" : "";
}

function renderCommitMode(strategy: CommitStrategy): void {
  currentCommitStrategy = strategy;
  setRadioGroup(commitModeBtns, "strategy", strategy);
}

const LANG_ENTRIES: Array<[string, string]> = SUPPORTED_LANGUAGES.map((l) => [l.code, l.label]);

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
  if (opts.speakerMode !== currentSpeakerMode) renderSpeakerMode(opts.speakerMode);
  if (opts.commitStrategy !== currentCommitStrategy) renderCommitMode(opts.commitStrategy);
  if (langSelect.options.length === 0 || langSelect.value !== opts.language || secondaryLangSelect.value !== normSec) {
    populateLanguageSelects(opts.language, opts.secondaryLanguage);
  }
  if (multilangCheck.checked !== opts.multilangMode) multilangCheck.checked = opts.multilangMode;
  if (noVerbatimCheck.checked !== opts.noVerbatim) noVerbatimCheck.checked = opts.noVerbatim;
}

function renderBackdrop(before: string, unsettled: string, after: string): void {
  const hasUnsettled = unsettled.length > 0;
  if (!hasUnsettled) {
    if (transcriptWrap.classList.contains("has-unsettled")) {
      transcriptWrap.classList.remove("has-unsettled");
      transcriptBackdrop.replaceChildren();
    }
    return;
  }
  transcriptWrap.classList.add("has-unsettled");
  const frag = document.createDocumentFragment();
  if (before) frag.append(document.createTextNode(before));
  const span = document.createElement("span");
  span.className = "unsettled";
  span.textContent = unsettled;
  frag.append(span);
  if (after) frag.append(document.createTextNode(after));
  if ((before + unsettled + after).endsWith("\n")) frag.append(document.createTextNode("\u200b"));
  transcriptBackdrop.replaceChildren(frag);
}

function renderReadOnlyTranscript(settled: string, unsettled: string): void {
  if (wasReadOnlyMode && settled === lastRoSettled && unsettled === lastRoUnsettled) return;
  lastRoSettled = settled;
  lastRoUnsettled = unsettled;
  const nearBottom = transcriptBox.scrollHeight - transcriptBox.scrollTop - transcriptBox.clientHeight <= 16;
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

function renderSetup(setup: SetupStatus): void {
  currentSetup = setup;
  const { inputAccess: inp, gnomeOsd: osd } = setup;

  const partial = `${inp.grabbedCount} active, ${inp.deniedCount} locked`;
  inputSetupStatus.textContent = inp.installed
    ? inp.deniedCount === 0 ? `All active (${inp.grabbedCount})` : partial
    : inp.grabbedCount > 0 ? partial : "Not installed";
  inputSetupStatus.className =
    inp.installed && inp.deniedCount === 0 ? "ok" : inp.deniedCount > 0 ? "warn" : "muted";
  inputSetupBtn.textContent = inp.installed ? "Uninstall" : "Install";
  inputSetupStatus.title = [
    inp.grabbedNames.length && `Grabbed: ${inp.grabbedNames.join(", ")}`,
    inp.deniedNames.length && `Locked: ${inp.deniedNames.join(", ")}`,
  ].filter(Boolean).join("\n");

  osdSetupRow.hidden = !osd.supported;
  if (osd.supported) {
    const [text, cls] = !osd.installed
      ? ["Not installed", "muted"]
      : osd.enabled ? ["Active", "ok"]
      : osd.needsRelogin ? ["Relogin to activate", "warn"]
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
  const prevGrabbed = lastState?.inputd.grabbedNames.length;
  lastState = snap;
  syncDictationControls(snap);
  if (snap.activeDeviceId && cachedDevices && micSelect.value !== snap.activeDeviceId) {
    renderMicOptions(snap.activeDeviceId);
    if (snap.activeDeviceId !== "default" && !cachedDevices.some((d) => d.id === snap.activeDeviceId)) {
      void loadDevices().catch(() => {});
    }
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

  const latencyMs = snap.metrics.endToFinalMs;
  setText(latencyText, latencyMs !== null ? `Latency: ${latencyMs} ms` : "");
  const nextTitle =
    latencyMs !== null
      ? `End of listening to final transcript${snap.metrics.connectMs !== null ? ` (connect: ${snap.metrics.connectMs} ms)` : ""}`
      : "";
  if (latencyText.title !== nextTitle) latencyText.title = nextTitle;

  if (currentSpeakerMode === "everyone_with_names") {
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
  if (prevGrabbed !== undefined && prevGrabbed !== snap.inputd.grabbedNames.length) {
    void api<SetupStatus>("/api/v1/setup").then(renderSetup);
  }
}

function renderConfig(cfg: OpenScribeConfig): void {
  syncDictationControls({
    speakerMode: cfg.elevenlabs.speakerMode ?? "everyone",
    language: cfg.elevenlabs.language ?? "en",
    secondaryLanguage: cfg.elevenlabs.secondaryLanguage ?? "",
    multilangMode: Boolean(cfg.elevenlabs.multilangMode),
    commitStrategy: cfg.elevenlabs.handsFreeCommitStrategy || "turn_prediction",
    noVerbatim: Boolean(cfg.elevenlabs.noVerbatim),
  });
  modelInput.value = cfg.elevenlabs.modelId;
  modSelect.value = cfg.hotkey.modifier;
  keyInput.value = cfg.hotkey.key;
  stopKeyInput.value = cfg.hotkey.stopKey;
  const mod = cfg.hotkey.modifier || "super";
  transcriptBox.placeholder = `Hold ${mod[0]!.toUpperCase()}${mod.slice(1)}+${(cfg.hotkey.key || "v").toUpperCase()} to dictate`;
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
  if (currentSpeakerMode === "everyone_with_names") renderReadOnlyTranscript("", "");
  else renderTranscriptVisual();
  void postAction("clear-transcript");
});

pttBtn.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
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
  void postAction(lastState?.state === "handsfree_recording" ? "stop" : "handsfree-start");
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

for (const btn of speakerModeBtns) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.mode as SpeakerMode | undefined;
    if (!mode || mode === currentSpeakerMode) return;
    renderSpeakerMode(mode);
    if (lastState) {
      renderState({
        ...lastState,
        speakerMode: mode,
        ...(mode === "everyone_with_names" ? { lastTranscript: transcriptBox.value } : {}),
      });
    }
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
for (const input of [micSelect, secondaryLangSelect, multilangCheck, modSelect, keyInput, stopKeyInput, modelInput, noVerbatimCheck]) {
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
