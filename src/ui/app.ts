import type {
  AudioDevice,
  CommitStrategy,
  LogEntry,
  OpenScribeConfig,
  SetupStatus,
  StateSnapshot,
} from "../core/types.ts";

const token = new URLSearchParams(location.search).get("token") ?? "";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const statusDot = $<HTMLSpanElement>("status-dot");
const pauseBtn = $<HTMLButtonElement>("pause-btn");
const rmsBar = $<HTMLDivElement>("rms-bar");
const transcriptBox = $<HTMLDivElement>("transcript-box");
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

let currentConfig: OpenScribeConfig | null = null;
let lastState: StateSnapshot | null = null;
let currentSetup: SetupStatus | null = null;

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
  const prevConnected = lastState?.inputd.grabbedNames.length;
  lastState = snap;

  statusDot.className =
    "dot " +
    (snap.paused
      ? "paused"
      : snap.state === "committing"
        ? "committing"
        : snap.state === "handsfree_recording"
          ? "handsfree"
          : snap.state === "ptt_recording" || snap.state === "double_tap_wait"
            ? "ptt"
            : "idle");

  pauseBtn.textContent = snap.paused ? "Resume" : "Pause";
  handsfreeBtn.textContent = snap.state === "handsfree_recording" ? "Stop" : "Hands-Free";
  handsfreeBtn.className = snap.state === "handsfree_recording" ? "btn btn-danger" : "btn";

  rmsBar.style.width = `${Math.round(snap.rmsLevel * 100)}%`;

  const combo = currentConfig
    ? `${capitalize(currentConfig.hotkey.modifier)}+${currentConfig.hotkey.key.toUpperCase()}`
    : "Super+V";

  if (snap.lastError) {
    transcriptBox.innerHTML = `<span class="error">${escapeHtml(snap.lastError)}</span>`;
  } else if (snap.interimText) {
    transcriptBox.innerHTML = `<span class="interim">${escapeHtml(snap.interimText)}</span>`;
  } else if (snap.lastTranscript) {
    transcriptBox.textContent = snap.lastTranscript;
  } else {
    transcriptBox.innerHTML = `<span class="muted">Hold ${escapeHtml(combo)} to dictate</span>`;
  }

  const sec = snap.secretStatus;
  if (sec.configured) {
    const sourceLabel = {
      env: "ENV",
      keyring: "Keyring",
      dotfile: "File",
      none: "",
    }[sec.source];
    const preview = sec.masked ? ` (${sec.masked})` : "";
    apiKeyInput.placeholder = `Saved in ${sourceLabel}${preview}`;
    apiKeyInput.classList.toggle("has-key", sec.source !== "dotfile");
    apiKeyInput.classList.toggle("has-key-warn", sec.source === "dotfile");
    apiKeyInput.title =
      sec.warning ?? `API key stored in ${sourceLabel}${preview}. Enter a new key to replace.`;
    clearKeyBtn.disabled = sec.source === "env";
    clearKeyBtn.title =
      sec.source === "env" ? "Controlled by ELEVENLABS_API_KEY env var" : "Remove saved API key";
  } else {
    apiKeyInput.placeholder = "Enter ElevenLabs API key";
    apiKeyInput.classList.remove("has-key", "has-key-warn");
    apiKeyInput.title = sec.keyringAvailable
      ? "Will save to GNOME Keyring (libsecret)"
      : "Will save to ~/.config/openscribe/secrets.json (0600)";
    clearKeyBtn.disabled = true;
    clearKeyBtn.title = "No saved API key";
  }

  if (prevConnected !== undefined && prevConnected !== snap.inputd.grabbedNames.length) {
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
  const row = document.createElement("div");
  row.className = `log-item ${entry.level}`;
  const time = new Date(entry.ts).toLocaleTimeString([], { hour12: false });
  row.textContent = `[${time}] ${entry.message}`;
  logList.append(row);
  while (logList.children.length > 40) logList.firstChild?.remove();
  logList.scrollTop = logList.scrollHeight;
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

pttBtn.addEventListener("pointerdown", () => {
  void api("/api/v1/action/ptt-start", { method: "POST" });
});
const releasePtt = () => {
  if (lastState?.state === "ptt_recording") {
    void api("/api/v1/action/ptt-end", { method: "POST" });
  }
};
pttBtn.addEventListener("pointerup", releasePtt);
pttBtn.addEventListener("pointerleave", releasePtt);

handsfreeBtn.addEventListener("click", () => {
  void api("/api/v1/action/handsfree-toggle", { method: "POST" });
});
pauseBtn.addEventListener("click", () => {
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
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data)) as { type: string; data: unknown };
      if (msg.type === "state") renderState(msg.data as StateSnapshot);
      else if (msg.type === "log") appendLog(msg.data as LogEntry);
    } catch {}
  };
  ws.onclose = () => setTimeout(connectWs, 1000);
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

async function boot(): Promise<void> {
  try {
    const [cfg, state, logs, setup] = await Promise.all([
      api<OpenScribeConfig>("/api/v1/config"),
      api<StateSnapshot>("/api/v1/state"),
      api<{ logs: LogEntry[] }>("/api/v1/logs"),
      api<SetupStatus>("/api/v1/setup"),
    ]);
    renderConfig(cfg);
    renderState(state);
    renderSetup(setup);
    logs.logs.forEach(appendLog);
    await loadDevices();
    connectWs();
  } catch (err) {
    transcriptBox.innerHTML = `<span class="muted">Connecting to daemon... (${escapeHtml(err instanceof Error ? err.message : "offline")})</span>`;
    setTimeout(() => void boot(), 1200);
  }
}

void boot();
