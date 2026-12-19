import type {
  AudioDevice,
  CommitStrategy,
  LogEntry,
  OpenScribeConfig,
  SetupStatus,
  StateSnapshot,
} from "../core/types.ts";
import { TranscriptBuffer } from "./transcript-buffer.ts";

const token = new URLSearchParams(location.search).get("token") ?? "";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const statusDot = $<HTMLSpanElement>("status-dot");
const pauseBtn = $<HTMLButtonElement>("pause-btn");
const rmsBar = $<HTMLDivElement>("rms-bar");
const transcriptWrap = $<HTMLDivElement>("transcript-wrap");
const transcriptBackdrop = $<HTMLDivElement>("transcript-backdrop");
const transcriptBox = $<HTMLTextAreaElement>("transcript-box");
const errorText = $<HTMLSpanElement>("error-text");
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
const speakerLockCheck = $<HTMLInputElement>("speaker-lock-check");
const modSelect = $<HTMLSelectElement>("mod-select");
const keyInput = $<HTMLInputElement>("key-input");
const stopKeyInput = $<HTMLInputElement>("stop-key-input");

const inputSetupStatus = $<HTMLSpanElement>("input-setup-status");
const inputSetupBtn = $<HTMLButtonElement>("input-setup-btn");
const osdSetupRow = $<HTMLDivElement>("osd-setup-row");
const osdSetupStatus = $<HTMLSpanElement>("osd-setup-status");
const osdSetupBtn = $<HTMLButtonElement>("osd-setup-btn");
const setupMsg = $<HTMLParagraphElement>("setup-msg");

const commitSelect = $<HTMLSelectElement>("commit-select");
const modelInput = $<HTMLInputElement>("model-input");
const noVerbatimCheck = $<HTMLInputElement>("noverbatim-check");
const logList = $<HTMLDivElement>("log-list");

const buffer = new TranscriptBuffer();
let currentConfig: OpenScribeConfig | null = null;
let lastState: StateSnapshot | null = null;
let currentSetup: SetupStatus | null = null;
let lastCommittedSeq = 0;
let wasActive = false;
let pttPointerHeld = false;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
let activeWs: WebSocket | null = null;

function setText(el: HTMLElement, value: string): void {
  if (el.textContent !== value) el.textContent = value;
}

function setClass(el: HTMLElement, value: string): void {
  if (el.className !== value) el.className = value;
}

function renderPttButton(): void {
  const isPttActive = pttPointerHeld || lastState?.state === "ptt_recording";
  setText(pttBtn, isPttActive ? "Release to end" : "Push to talk");
  setClass(pttBtn, isPttActive ? "btn btn-danger" : "btn btn-primary");
}

function notifyWindowFocus(focused: boolean): void {
  if (activeWs && activeWs.readyState === WebSocket.OPEN) {
    try {
      activeWs.send(JSON.stringify({ type: "ui_window_focus", focused }));
    } catch {}
  }
}

const supportsFieldSizing =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("field-sizing", "content");

function autoSizeTranscript(): void {
  if (!supportsFieldSizing) {
    transcriptBox.style.height = "auto";
    transcriptBox.style.height = `${Math.min(160, Math.max(28, transcriptBox.scrollHeight))}px`;
  }
  syncBackdropScroll();
}

function syncBackdropScroll(): void {
  transcriptBackdrop.scrollTop = transcriptBox.scrollTop;
  transcriptBackdrop.scrollLeft = transcriptBox.scrollLeft;
}

function renderTranscriptVisual(nextSel?: { start: number; end: number }): void {
  const isFocused = document.activeElement === transcriptBox;
  if (transcriptBox.value !== buffer.text) {
    transcriptBox.value = buffer.text;
    if (isFocused && nextSel) {
      transcriptBox.setSelectionRange(nextSel.start, nextSel.end);
    }
  }

  const hasUnsettled = buffer.hasUnsettled;
  transcriptWrap.classList.toggle("has-unsettled", hasUnsettled);

  if (hasUnsettled) {
    const { before, unsettled, after } = buffer.getParts();
    const frag = document.createDocumentFragment();
    if (before) frag.append(document.createTextNode(before));
    const span = document.createElement("span");
    span.className = "unsettled";
    span.textContent = unsettled;
    frag.append(span);
    if (after) frag.append(document.createTextNode(after));
    // Trailing zero-width space preserves final newline height parity with textarea
    if (buffer.text.endsWith("\n")) frag.append(document.createTextNode("\u200b"));
    transcriptBackdrop.replaceChildren(frag);
  } else {
    transcriptBackdrop.replaceChildren();
  }

  autoSizeTranscript();
  syncTranscriptControls();
}

function syncTranscriptControls(): void {
  const hasText = transcriptBox.value.trim().length > 0;
  copyTextBtn.disabled = !hasText;
  clearTextBtn.disabled = !hasText;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (token) headers.set("X-OpenScribe-Token", token);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const resp = await fetch(path, { ...init, headers });
  if (!resp.ok) {
    let msg = await resp.text();
    try {
      const parsed = JSON.parse(msg) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {}
    throw new Error(msg);
  }
  return (await resp.json()) as T;
}

function showSetupNotice(text: string, isError = false): void {
  setupMsg.textContent = text;
  setupMsg.className = isError ? "setup-msg error" : "setup-msg";
  setupMsg.hidden = !text;
}

function renderSetup(setup: SetupStatus): void {
  currentSetup = setup;

  const inp = setup.inputAccess;
  if (inp.installed) {
    inputSetupStatus.textContent =
      inp.deniedCount === 0
        ? `All active (${inp.grabbedCount})`
        : `${inp.grabbedCount} active, ${inp.deniedCount} locked`;
    inputSetupStatus.className = inp.deniedCount === 0 ? "ok" : "warn";
    inputSetupBtn.textContent = "Uninstall";
  } else {
    inputSetupStatus.textContent =
      inp.grabbedCount > 0
        ? `${inp.grabbedCount} active, ${inp.deniedCount} locked`
        : "Not installed";
    inputSetupStatus.className = inp.deniedCount > 0 ? "warn" : "muted";
    inputSetupBtn.textContent = "Install";
  }
  inputSetupStatus.title = [
    inp.grabbedNames.length ? `Grabbed: ${inp.grabbedNames.join(", ")}` : "",
    inp.deniedNames.length ? `Locked: ${inp.deniedNames.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const osd = setup.gnomeOsd;
  osdSetupRow.hidden = !osd.supported;
  if (osd.supported) {
    if (osd.installed) {
      if (osd.enabled) {
        osdSetupStatus.textContent = "Active";
        osdSetupStatus.className = "ok";
      } else if (osd.needsRelogin) {
        osdSetupStatus.textContent = "Relogin to activate";
        osdSetupStatus.className = "warn";
      } else {
        osdSetupStatus.textContent = "Installed (disabled)";
        osdSetupStatus.className = "warn";
      }
      osdSetupBtn.textContent = "Uninstall";
    } else {
      osdSetupStatus.textContent = "Not installed";
      osdSetupStatus.className = "muted";
      osdSetupBtn.textContent = "Install";
    }
  }
}

function renderState(snap: StateSnapshot): void {
  const prevGrabbed = lastState?.inputd.grabbedNames.length;
  lastState = snap;

  const active =
    snap.state === "ptt_recording" ||
    snap.state === "double_tap_wait" ||
    snap.state === "handsfree_recording" ||
    snap.state === "committing";

  setClass(
    statusDot,
    "dot " +
      (snap.paused
        ? "paused"
        : snap.state === "committing"
          ? "committing"
          : snap.state === "handsfree_recording"
            ? "handsfree"
            : snap.state === "ptt_recording" || snap.state === "double_tap_wait"
              ? "ptt"
              : "idle"),
  );

  renderPttButton();
  setText(pauseBtn, snap.paused ? "Resume" : "Pause");

  const isHandsFree = snap.state === "handsfree_recording";
  const isCommitting = snap.state === "committing";
  setText(handsfreeBtn, isHandsFree ? "Stop" : isCommitting ? "Flushing..." : "Hands-Free");
  setClass(handsfreeBtn, isHandsFree ? "btn btn-danger" : "btn");
  handsfreeBtn.disabled = isCommitting || snap.paused;

  rmsBar.style.width = `${Math.round(snap.rmsLevel * 100)}%`;

  const combo = currentConfig
    ? `${capitalize(currentConfig.hotkey.modifier)}+${currentConfig.hotkey.key.toUpperCase()}`
    : "Super+V";
  const nextPlaceholder = `Hold ${combo} to dictate`;
  if (transcriptBox.placeholder !== nextPlaceholder) {
    transcriptBox.placeholder = nextPlaceholder;
  }
  const nextErr = snap.lastError ?? "";
  setText(errorText, nextErr);
  if (errorText.title !== nextErr) errorText.title = nextErr;

  const isFocused = document.activeElement === transcriptBox;
  let sel = isFocused
    ? { start: transcriptBox.selectionStart, end: transcriptBox.selectionEnd }
    : undefined;
  let changed = false;

  // Starting a fresh dictation session: anchor at cursor if user focused textarea, else end.
  if (active && !wasActive) {
    const anchor = isFocused ? transcriptBox.selectionStart : buffer.text.length;
    buffer.anchorAt(anchor);
  }

  // Apply newly committed segment into the tracked range (promotes gray -> settled white).
  if (snap.lastCommitted && snap.lastCommitted.seq > lastCommittedSeq) {
    lastCommittedSeq = snap.lastCommitted.seq;
    sel = buffer.commitSegment(snap.lastCommitted.text, sel);
    changed = true;
  }

  // Update unsettled (gray) interim text inside `[unsettledStart, unsettledEnd]`.
  if (active) {
    const prevText = buffer.text;
    const prevEnd = buffer.unsettledEnd;
    sel = buffer.setUnsettled(snap.unsettledText, sel);
    if (buffer.text !== prevText || buffer.unsettledEnd !== prevEnd) changed = true;
  } else if (wasActive || buffer.hasUnsettled) {
    sel = buffer.clearUnsettled(sel);
    changed = true;
  }

  wasActive = active;
  if (changed) {
    renderTranscriptVisual(sel);
  } else {
    syncTranscriptControls();
  }

  const sec = snap.secretStatus;
  if (sec.configured) {
    const sourceLabel = {
      env: "ENV",
      keyring: "Keyring",
      dotfile: "File",
      none: "",
    }[sec.source];
    const ph = `Saved in ${sourceLabel}`;
    if (apiKeyInput.placeholder !== ph) apiKeyInput.placeholder = ph;
    apiKeyInput.classList.toggle("has-key", sec.source !== "dotfile");
    apiKeyInput.classList.toggle("has-key-warn", sec.source === "dotfile");
    apiKeyInput.title =
      sec.warning ?? `API key stored in ${sourceLabel}. Enter a new key to replace.`;
    clearKeyBtn.disabled = sec.source === "env";
    clearKeyBtn.title =
      sec.source === "env" ? "Controlled by ELEVENLABS_API_KEY env var" : "Remove saved API key";
  } else {
    const ph = "Enter ElevenLabs API key";
    if (apiKeyInput.placeholder !== ph) apiKeyInput.placeholder = ph;
    apiKeyInput.classList.remove("has-key", "has-key-warn");
    apiKeyInput.title = sec.keyringAvailable
      ? "Will save to GNOME Keyring (libsecret)"
      : "Will save to ~/.config/openscribe/secrets.json (0600)";
    clearKeyBtn.disabled = true;
    clearKeyBtn.title = "No saved API key";
  }

  if (prevGrabbed !== undefined && prevGrabbed !== snap.inputd.grabbedNames.length) {
    void loadSetup();
  }
}

function renderDevices(devices: AudioDevice[], selectedId: string): void {
  micSelect.replaceChildren();
  micSelect.append(new Option("System Default", "default"));
  for (const d of devices) {
    micSelect.append(new Option(d.isDefault ? `${d.label} (Default)` : d.label, d.id));
  }
  micSelect.value = selectedId || "default";
}

function renderConfig(cfg: OpenScribeConfig): void {
  currentConfig = cfg;
  const langVal = cfg.elevenlabs.language ?? "en";
  if (![...langSelect.options].some((o) => o.value === langVal)) {
    langSelect.append(new Option(langVal, langVal));
  }
  langSelect.value = langVal;

  speakerLockCheck.checked = Boolean(cfg.elevenlabs.speakerLock);
  commitSelect.value = cfg.elevenlabs.handsFreeCommitStrategy || "turn_prediction";
  modelInput.value = cfg.elevenlabs.modelId;
  noVerbatimCheck.checked = cfg.elevenlabs.noVerbatim;

  modSelect.value = cfg.hotkey.modifier;
  keyInput.value = cfg.hotkey.key;
  stopKeyInput.value = cfg.hotkey.stopKey;
  if (lastState) renderState(lastState);
}

function appendLog(entry: LogEntry): void {
  const pageX = window.scrollX;
  const pageY = window.scrollY;
  const wasNearBottom =
    logList.scrollHeight - logList.scrollTop - logList.clientHeight <= 16;

  const row = document.createElement("div");
  row.className = `log-item ${entry.level}`;
  const time = new Date(entry.ts).toLocaleTimeString([], { hour12: false });
  row.textContent = `[${time}] ${entry.message}`;
  logList.append(row);
  while (logList.children.length > 40) logList.firstChild?.remove();

  if (wasNearBottom && logList.clientHeight > 0 && logList.scrollHeight > logList.clientHeight) {
    logList.scrollTop = logList.scrollHeight - logList.clientHeight;
  }
  if (window.scrollY !== pageY || window.scrollX !== pageX) {
    window.scrollTo(pageX, pageY);
  }
}

async function loadDevices(): Promise<void> {
  const { devices } = await api<{ devices: AudioDevice[] }>("/api/v1/devices");
  renderDevices(devices, currentConfig?.audio.deviceId ?? "default");
}

async function loadSetup(): Promise<void> {
  const setup = await api<SetupStatus>("/api/v1/setup");
  renderSetup(setup);
}

async function saveConfigPatch(): Promise<void> {
  const commitMode = commitSelect.value as CommitStrategy;
  const updated = await api<OpenScribeConfig>("/api/v1/config", {
    method: "PATCH",
    body: JSON.stringify({
      audio: { deviceId: micSelect.value },
      elevenlabs: {
        modelId: modelInput.value.trim() || "scribe_v3_live",
        language: langSelect.value,
        speakerLock: speakerLockCheck.checked,
        pttCommitStrategy: commitMode,
        handsFreeCommitStrategy: commitMode,
        noVerbatim: noVerbatimCheck.checked,
      },
      hotkey: {
        modifier: modSelect.value,
        key: keyInput.value.trim().toLowerCase() || "v",
        stopKey: stopKeyInput.value.trim().toLowerCase() || "escape",
      },
    }),
  });
  renderConfig(updated);
}

async function runSetupAction(
  btn: HTMLButtonElement,
  target: "input-access" | "gnome-osd",
  action: "install" | "uninstall",
): Promise<void> {
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = action === "install" ? "Installing..." : "Removing...";
  showSetupNotice("");
  try {
    const res = await api<{ message: string; status: SetupStatus }>(
      `/api/v1/setup/${target}/${action}`,
      { method: "POST" },
    );
    renderSetup(res.status);
    showSetupNotice(res.message);
  } catch (err) {
    btn.textContent = orig;
    showSetupNotice(err instanceof Error ? err.message : String(err), true);
  } finally {
    btn.disabled = false;
  }
}

// Guard gray unsettled text from accidental user edits while keeping all white text editable.
transcriptBox.addEventListener("beforeinput", (ev) => {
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
  buffer.applyUserEdit(transcriptBox.value, transcriptBox.selectionStart);
  renderTranscriptVisual();
});

transcriptBox.addEventListener("scroll", syncBackdropScroll);
window.addEventListener("focus", () => notifyWindowFocus(true));
window.addEventListener("blur", () => notifyWindowFocus(false));
document.addEventListener("visibilitychange", () => {
  notifyWindowFocus(!document.hidden && document.hasFocus());
});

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
  renderTranscriptVisual();
  void api("/api/v1/action/clear-transcript", { method: "POST" });
});

pttBtn.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  ev.preventDefault();
  pttPointerHeld = true;
  renderPttButton();
  try {
    pttBtn.setPointerCapture(ev.pointerId);
  } catch {}
  void api("/api/v1/action/ptt-start", { method: "POST" });
});

const releasePtt = (ev: PointerEvent) => {
  if (!pttPointerHeld) return;
  pttPointerHeld = false;
  try {
    if (pttBtn.hasPointerCapture(ev.pointerId)) {
      pttBtn.releasePointerCapture(ev.pointerId);
    }
  } catch {}
  renderPttButton();
  void api("/api/v1/action/ptt-end", { method: "POST" });
};
pttBtn.addEventListener("pointerup", releasePtt);
pttBtn.addEventListener("pointercancel", releasePtt);

handsfreeBtn.addEventListener("click", () => {
  handsfreeBtn.blur();
  // When in hands-free mode, dispatch the exact same `stop` action as Escape
  // so audio flushes immediately even while unsettled interim text is streaming.
  const endpoint =
    lastState?.state === "handsfree_recording"
      ? "/api/v1/action/stop"
      : "/api/v1/action/handsfree-start";
  void api(endpoint, { method: "POST" });
});
pauseBtn.addEventListener("click", () => {
  pauseBtn.blur();
  void api("/api/v1/action/toggle-pause", { method: "POST" });
});
refreshMicsBtn.addEventListener("click", () => void loadDevices());

inputSetupBtn.addEventListener("click", () => {
  const action = currentSetup?.inputAccess.installed ? "uninstall" : "install";
  void runSetupAction(inputSetupBtn, "input-access", action);
});

osdSetupBtn.addEventListener("click", () => {
  const action = currentSetup?.gnomeOsd.installed ? "uninstall" : "install";
  void runSetupAction(osdSetupBtn, "gnome-osd", action);
});

for (const el of [
  micSelect,
  langSelect,
  speakerLockCheck,
  modSelect,
  keyInput,
  stopKeyInput,
  commitSelect,
  modelInput,
  noVerbatimCheck,
]) {
  el.addEventListener("change", () => void saveConfigPatch());
}

saveKeyBtn.addEventListener("click", async () => {
  const val = apiKeyInput.value.trim();
  if (!val) return;
  await api("/api/v1/secrets/elevenlabs", {
    method: "PUT",
    body: JSON.stringify({ apiKey: val }),
  });
  apiKeyInput.value = "";
});

clearKeyBtn.addEventListener("click", async () => {
  await api("/api/v1/secrets/elevenlabs", { method: "DELETE" });
});

function connectWs(): void {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
  activeWs = ws;
  ws.onopen = () => {
    notifyWindowFocus(document.hasFocus());
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data)) as { type: string; data: unknown };
      if (msg.type === "state") renderState(msg.data as StateSnapshot);
      else if (msg.type === "log") appendLog(msg.data as LogEntry);
    } catch {}
  };
  ws.onclose = () => {
    if (activeWs === ws) activeWs = null;
    setTimeout(connectWs, 1000);
  };
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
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
    await loadDevices();
    connectWs();
  } catch (err) {
    errorText.textContent = `Connecting to daemon... (${err instanceof Error ? err.message : "offline"})`;
    setTimeout(() => void boot(), 1200);
  }
}

void boot();
