# OpenScribe — Linux Wayland Speech-to-Text Architecture

> **Target platform:** Linux-only desktop dictation engine, empirically validated on **Ubuntu 26.04.1 LTS (GNOME Shell 50.1 / Mutter 50.1, Wayland, PipeWire 1.6.2)** and designed with pluggable backends to generalize cleanly across **KDE Plasma 6, Sway, Hyprland, Niri, and X11**.

---

## 1. Executive Summary & Recommended Stack

OpenScribe uses a **modular daemon + thin native shells** architecture optimized for three goals:
1. **Zero-drop, low-latency Hands-Free & Push-to-Talk dictation** (unified `Super+V` tap/hold + `Escape`) with deterministic precedence over OS shortcuts.
2. **Ultra-lightweight footprint (~20–45 MB idle RSS, 0 MB WebKit RAM in background)** — no Electron, no Rust/Tauri compilation bottleneck.
3. **Sub-second (<100 ms) AI iteration feedback loop** — unified TypeScript/ESM codebase with Bun's native bundler + HMR, plus one tiny (~350 LOC) zero-dependency C99 input daemon that compiles in <80 ms with stock `gcc`.

| Subsystem | Recommended Choice | Idle Footprint / Speed | Why It Beats Alternatives |
| :--- | :--- | :--- | :--- |
| **Core Daemon & Web Server** | **Bun 1.4.0 (TypeScript)** | ~15 MB RSS, 6 ms start, <50 ms HMR | Built-in TS, `WebSocket` with custom headers (`xi-api-key`), native HTML/TS/CSS bundler + `--hot`, native `Bun.secrets` (`libsecret`), Unix sockets. Zero Webpack/Vite/Cargo toolchain. |
| **Mini Settings UI Shell** | **On-demand GJS + WebKitGTK** (`GTK 4 + Adw 1 + WebKit 6.0` auto-detected first; falls back cleanly to preinstalled `GTK 3 + WebKit2 4.1`) | **0 MB idle** (42 ms spawn; exits on close) | Uses preinstalled system WebKitGTK (`2.52.6`) with Wayland `XDG_ACTIVATION_TOKEN` focus raise. Beats Electron (300+ MB), Tauri (slow Rust builds), Neutralinojs (Wayland bugs), `Bun.WebView` (headless CDP Chrome only), and Python PyGObject (3× slower spawn, 2nd language). |
| **Dock / System Tray** | **Pure `Gio.DBus` GJS SNI Helper** (`org.kde.StatusNotifierItem` + `com.canonical.dbusmenu`) | ~33 MB RSS, 0 GTK3, 0 warnings | Zero GTK3 and zero deprecated `libayatana-appindicator` dependency. Works natively on Ubuntu GNOME 50 (`ubuntu-appindicators@ubuntu.com`), KDE Plasma 6, Sway/Waybar, and Hyprland. Supports SVG icon swaps, middle-click pause, `XAyatanaLabel`, and Wayland `ProvideXdgActivationToken`. |
| **Floating OSD / Interim HUD** | **Pluggable 3-Tier OSD** (GNOME Shell Ext → `gtk4-layer-shell` → `XAyatanaLabel`) | <1 MB (GNOME) / ~50 MB (wlroots) / 0 MB (tray label) | GNOME Mutter 50.1 lacks `zwlr_layer_shell_v1`, blocks `org.gnome.Shell.ShowOSD` via a 4-sender allowlist, and steals focus on regular `xdg_toplevel` windows. The 3-tier design gives non-focus-stealing live interim captions everywhere. |
| **Audio Capture & Mic Picker** | **PipeWire CLI (`pw-dump` + `pw-record --container=raw`)** with PulseAudio & ALSA fallbacks | **19 ms cold start**, 0 MB idle, on-demand | Empirical benchmark proved `--container=raw` avoids both the default `.au` big-endian header bug and `--raw`'s glibc 4 KiB buffering trap (180 ms). On-demand capture avoids Bluetooth A2DP→HFP degradation and permanent GNOME orange mic dot. |
| **STT Engine** | **ElevenLabs `scribe_v3_live` WebSocket** (following `chuanqisun/code/half-duplex-transcription`) | Direct `xi-api-key` header (saves ~100 ms token hop) | Immediate T=0 ms `ReadableStream` pre-connection PCM queue + 1-chunk lookbehind manual `commit: true` flush + multi-segment accumulation past 36 s auto-commit. |
| **Hotkeys & Text Injection** | **`openscribe-inputd` (single-file C99 `evdev` + `EVIOCGRAB` + `uinput`)** + modular IPC/CLI | ~1.5 MB RSS, <80 ms `gcc` build, sub-ms latency | Only universal Linux solution that deterministically overrides GNOME `<Super>v`, suppresses Overview via `KEY_F24`, dynamically swallows `Escape` only while listening, prevents stuck `Super` during injection, coexists with KMonad, and works across GNOME/KDE/Sway/Hyprland/X11. |
| **Secret Storage** | **`ENV` → `Bun.secrets` (`libsecret`) → `0600` dotfile** | 0 extra deps | `Bun.secrets` binds directly to preinstalled `libsecret-1-0` → `gnome-keyring-daemon` (`org.freedesktop.secrets`), even though `secret-tool` CLI is not installed by default on Ubuntu 26.04. |

---

## 2. System Architecture & Data Flow

```mermaid
flowchart LR
    subgraph InputLayer["Pluggable Input Layer"]
        KBD["Physical / KMonad Keyboards<br/>(/dev/input/event*)"]
        INPUTD["openscribe-inputd (C99)<br/>EVIOCGRAB + uinput passthrough<br/>+ uinput text injector"]
        CTL["openscribe-ctl CLI /<br/>Compositor Hooks / External API"]
    end

    subgraph Core["OpenScribe Core Daemon (Bun / TypeScript)"]
        SM["Dictation State Machine<br/>IDLE / PTT / HANDSFREE / COMMITTING / PAUSED"]
        AUD["Audio Backend<br/>PipeWire (pw-record --container=raw)<br/>Fallback: PulseAudio / ALSA"]
        BUF["Pre-Connect Audio Queue<br/>(ReadableStream PushStream)"]
        STT["ElevenLabs scribe_v3_live<br/>WebSocket Client (xi-api-key)"]
        SEC["Secret Store<br/>ENV → Bun.secrets → 0600 file"]
        API["Control & UI Server<br/>HTTP/REST + WS + Unix Socket"]
    end

    subgraph UX["Decoupled Linux Desktop Shells"]
        TRAY["Tray Helper (GJS)<br/>SNI Icon + Menu + XAyatanaLabel"]
        UI["On-Demand Mini UI (GJS WebKitGTK)<br/>0 MB RAM when closed, <50 ms HMR"]
        OSD["Pluggable OSD / Interim HUD<br/>1. GNOME Shell Ext (St/Clutter)<br/>2. gtk4-layer-shell (KDE/wlroots)<br/>3. XAyatanaLabel fallback"]
    end

    KBD --> INPUTD
    INPUTD -- "NDJSON: trigger_down / trigger_up /<br/>stop_key" --> SM
    CTL -- "HTTP / Unix IPC" --> API --> SM
    SM -- "T=0ms start capture" --> AUD --> BUF --> STT
    SEC --> STT
    STT -- "partial_transcript" --> API
    STT -- "committed_transcript" --> SM
    SM -- "NDJSON: type_text(utf8)" --> INPUTD
    INPUTD -- "Virtual Keyboard (/dev/uinput)" --> APP["Active Wayland / XWayland App"]
    API --> TRAY
    API --> UI
    API --> OSD
```

---

## 3. Subsystem Deep-Dives & Verified Wayland Ground Truth

### 3.1 Hotkeys, OS Precedence & Input Emulation (`openscribe-inputd`)

Verified directly on Ubuntu 26.04.1 LTS (`gnome-shell 50.1`, `libmutter-18`, `libei1 1.5.0`):
- **Default conflicts:** GNOME binds `<Super>v` to `toggle-message-tray` and bare `Super` release to Activities Overview (`overlay-key`).
- **Why portals fail here:**
  - `org.freedesktop.portal.GlobalShortcuts` cannot dynamically grab bare `Escape` only during Hands-Free mode, cannot auto-override `<Super>v` without user conflict resolution, is absent on Sway, and leaves physical `Super` pressed in `wl_seat` during key release races.
  - `org.freedesktop.portal.RemoteDesktop` + `libei 1.5.0` forces a persistent **orange "Stop Screen Sharing" banner** in GNOME Shell 50.1 (`remoteAccess.js`, 5 s minimum duration), lacks `ei_text` (only in `libei 1.6+`), and `NotifyKeyboardKeysym` drops characters outside the active XKB keymap.
  - `zwp_virtual_keyboard_manager_v1` (`wtype`) and `ext_data_control_manager_v1` (`wl-copy` without focus stealing) are **not implemented in Mutter 50.1**.

#### How `openscribe-inputd` Solves Every Edge Case
1. **Zero-lag passthrough & Overview suppression:**
   - Forwards `KEY_LEFTMETA` (`Super`) immediately so bare `Super` tap, `Super+Tab`, and `Super+Click` behave natively with 0 ms delay.
   - The instant the configured trigger key (`KEY_V` by default) is pressed while `Super` is held:
     1. **Swallows `KEY_V` down & up** — GNOME never receives `<Super>v`, so Notification Tray never opens.
     2. **Emits `KEY_F24` down/up + synthetic `KEY_LEFTMETA` up** to `uinput`.
        - *Verified XKB pitfall:* `KEY_F20`–`KEY_F23` map to `XF86AudioMicMute` and `XF86Touchpad*` in Ubuntu's `xkeyboard-config`! **`KEY_F24` (evdev 194)** maps cleanly to inert `F24`.
        - Mutter sees an intervening keypress before `Super` release, clearing `overlay_key_only_pressed` (**Overview never pops up**), AND `wl_seat` now has **zero held modifiers** even while the user's finger rests on `Super` (**eliminating stuck `Super+L` lock-screen bugs during typing!**).
     3. Sends `{"type":"trigger_down"}` immediately over Unix socket IPC and keeps swallowing `KEY_V` (including repeats) until `KEY_V` itself is released (`{"type":"trigger_up"}`), so releasing `Super` while continuing to hold `V` stays cleanly in Push-to-Talk without leaking `v`.
2. **Unified `Super+V` (Tap = Hands-Free, Hold = Push-to-Talk) + Dynamic `Escape`:**
   - Every `Super+V` press starts audio capture at **T=0 ms** in `handsfree_recording` (blue indicator, `grab_escape = true`) and starts a configurable hold timer (`holdThresholdMs`, default `500 ms`, adjustable `100 ms`–`2 s` in `100 ms` steps) — zero delay waiting to classify tap vs hold.
   - **Tap (`release < holdThresholdMs`):** releasing `V` cancels the hold timer and stays seamlessly in Hands-Free listening until stopped with `Escape` or another `Super+V` tap.
   - **Hold (`held >= holdThresholdMs`):** when the hold timer fires while `V` is still held (with or without `Super`), the live audio stream switches seamlessly to `ptt_recording` (red indicator) without interrupting capture; releasing `V` immediately transitions to `committing`.
   - Pressing `Escape` while in Hands-Free commits cleanly without reaching the focused window; pressing `Escape` while still holding `V` cancels cleanly. When `IDLE`, `Escape` passes through untouched.
3. **KMonad & Multi-Keyboard Coexistence (Verified on Local Host):**
   - Devices already grabbed by KMonad (`event3`) return `EBUSY` on `EVIOCGRAB` and are gracefully skipped.
   - `openscribe-inputd` grabs KMonad's virtual output (`KMonad output`, `event24`) AND external keyboards (`Dygma Raise Keyboard`, `event12`), while ignoring its own virtual keyboard (`OpenScribe Virtual Keyboard`, vendor `0x1D6B`, product `0x05C1`) to prevent feedback loops.
   - Checks `EVIOCGKEY` before grabbing so no currently held key is ever stranded, and watches `/dev/input` via `inotify` for USB/Bluetooth hotplug.
4. **Unified Layer-2 IBus + `uinput` Text Injection (`TextInjector`):**
   - **Primary (`shell/ibus.gjs` + `IbusTextInjector`):** Dynamically registers an unprivileged passthrough `IBus.Engine` (`layout="default"`, zero root, zero `/usr/share/ibus` XML, zero clipboard touch) over the session `ibus-daemon`. Activates at dictation start (~3 ms, hidden inside WS connect), commits arbitrary UTF-8 (CJK, accented scripts, fullwidth punctuation, emoji, multiline `\n`) atomically via `commit_text()` across GTK, WebKitGTK, Wayland Chromium/Edge, Ptyxis/terminals, and XWayland (`ibus-x11`), and restores any prior IBus IME when dictation ends.
   - **Automatic Fallback (`openscribe-inputd` `/dev/uinput`):** Used transparently whenever `ibus-daemon` is absent (Sway/Hyprland/`fcitx5`/headless) or the focused target has no IBus input context.
   - **Interim results:** Never fake inline interim text using `Backspace` spam (corrupts terminals, Vim, and undo stacks). Display live `partial_transcript` in the non-focus-stealing **floating OSD HUD** (and Mini UI), then commit finalized text cleanly.
5. **Stateless-First Security & Privilege Model (No `systemd` Required):**
   - **Zero-install default:** `daemon.ts` auto-builds and auto-spawns `dist/openscribe-inputd` as a managed child process (cleaned up on exit). Any keyboard with existing user ACLs (e.g., `Dygma Raise Keyboard`) + `/dev/uinput` works immediately with zero installation.
   - **Reversible 2-line `uaccess` udev rule (`scripts/install-input-access.sh` / `uninstall-input-access.sh`):** To also intercept `KMonad output` and built-in laptop keyboards without adding `$USER` to `input` or installing a `systemd` service, installs `/etc/udev/rules.d/70-openscribe.rules` (numbered before `73-seat-late.rules`) using `systemd-logind`'s dynamic `TAG+="uaccess"` seat ACLs (`udevadm trigger --action=change`, 100% removable). Installing via the UI automatically spawns/rescans `openscribe-inputd`, and surfaces `Re-login required` if 0 keyboards are active afterward.

---

### 3.2 Audio Probing & Low-Latency Capture (PipeWire → PulseAudio → ALSA)

Empirical benchmarks on this Ubuntu 26.04.1 machine (`PipeWire 1.6.2` + `WirePlumber 1.6.2`):

| Command | Cold First Byte | Chunk Cadence | Notes |
| :--- | ---: | ---: | :--- |
| `pw-record --rate=16000 --channels=1 --format=s16 -` | 145 ms | 21 ms | **Broken:** emits 24-byte `.au` header + big-endian PCM |
| `pw-record --raw ... --latency=20ms -` | 175 ms | 128 ms (4 KiB) | **Trap:** glibc stdio pipe block-buffering |
| **`pw-record --container=raw --rate=16000 --channels=1 --format=s16 --latency=20ms -`** | **19 ms** | **10.8 ms (342 B)** | **Winner:** libsndfile unbuffered `write(fd)`, verified 0-byte header & exact `S16_LE` |

- **Device enumeration:** `pw-dump` (~27 ms) filters `PipeWire:Interface:Node` where `media.class` is `Audio/Source` or `Audio/Source/Virtual`, excluding `.monitor` loopbacks; resolves default source from `PipeWire:Interface:Metadata` (`metadata.name === "default"`, key `default.audio.source`).
- **On-demand capture (never keep mic open while idle):** Prevents WirePlumber from downgrading Bluetooth headphones from stereo A2DP to mono HFP, keeps GNOME's orange top-bar microphone dot accurate as a real recording indicator, and allows USB/PCI audio suspend.
- **Generalization:** Automatic runtime probe selects `PipeWire` → `PulseAudio` (`pactl` + `parecord`) → `ALSA` (`arecord`).

---

### 3.3 ElevenLabs `scribe_v3_live` High-Performance WebSocket Pipeline

Modeled directly on [`chuanqisun/code/half-duplex-transcription`](https://github.com/chuanqisun/code/tree/master/half-duplex-transcription):

1. **Endpoint:** `wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=turn_prediction` (with configurable `model_id`, `language_code`, `secondary_languages`, `multilang_mode`, `diarize`, `infer_speaker_names`, `no_verbatim`, `keyterms`, and `commitStrategy`: `turn_prediction` | `vad` | `manual`).
2. **Direct Header Auth:** Because the Bun daemon is not a browser, it passes `headers: { "xi-api-key": apiKey }` directly on WebSocket upgrade (skipping the `/v1/single-use-token/realtime_scribe` HTTP roundtrip and cutting ~100 ms off startup). Single-use token exchange remains supported as an optional fallback.
3. **Zero-Drop Pre-Connection Buffering (`T=0 ms`):**
   - Keydown launches **PipeWire capture** and **WebSocket handshake** in parallel.
   - PCM chunks (~80–100 ms = 2560–3200 bytes) are pushed into a `ReadableStream` (`createPushStream()`).
   - While awaiting `session_started`, chunks buffer safely in memory (capped at 15 s / 480 KB).
   - Upon `session_started`, buffered chunks drain immediately in order, followed by live chunks.
4. **1-Chunk Lookbehind Manual Commit Flush:**
   - Mirrors `main.js`: always holds back one chunk (`held`), sending the previous chunk with `commit: false`.
   - On PTT release, captures a brief `~60 ms` trailing tail (so final consonant isn't clipped), closes the audio stream, and sends the final `held` chunk with `commit: true` (or empty commit frame if needed).
   - Accumulates all `committed_transcript` segments (handling `scribe_v3_live`'s ~36 s auto-commit ceiling transparently) and returns complete text + latency telemetry.

---

### 3.4 Lightweight Web UI, Tray & 3-Tier Wayland OSD

- **No Electron, No Tauri/Rust:**
  - `Bun.serve` serves `src/ui/index.html` with native TypeScript/CSS bundling and `--hot` HMR (**<50 ms** edit-to-render reload).
  - `shell/webview.gjs` (~75 LOC) launches a native WebKitGTK window in **42 ms** pointing at `http://127.0.0.1:<port>?token=<token>` (auto-selecting `WebKit 6.0` GTK4 for Wayland fractional scaling if `gir1.2-webkit-6.0` is installed, otherwise seamlessly using Ubuntu 26.04's preinstalled `WebKit2 4.1` GTK3). Closing the window terminates the GJS process → **0 MB background WebKit RAM**.
  - Auto-sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` if `/proc/driver/nvidia` exists.
- **Tray (`shell/tray.gjs`):**
  - Connects to the daemon over stdin/stdout NDJSON (zero port/auth plumbing, dies cleanly with daemon).
  - Pure `Gio.DBus` implementation of `org.kde.StatusNotifierItem` + `com.canonical.dbusmenu` (zero GTK3, zero deprecated `libayatana`), exposing state icons (`idle`, `ptt`, `handsfree`, `committing`, `paused`, `error`), `XAyatanaLabel` top-bar live text, middle-click Pause/Resume, and nested submenus mirroring the Main App's Dictation model (Mic, Speakers, Language + Secondary + Mid-sentence switching, Flush Mode, Fillers `Strip` / `Verbatim`).
- **3-Tier Non-Focus-Stealing OSD (Live Status + Interim Transcript):**
  1. **GNOME Shell 48–50 (`shell/gnome-osd/`):** ~150 LOC ESM extension rendering a click-through `St.BoxLayout` bottom-center pill inside `Main.uiGroup` over all windows (including fullscreen), driven by daemon WS (`role=osd`). Installed and pre-enabled automatically during `openscribe install` with zero `sudo` (GNOME Shell on Wayland discovers newly added local extensions on next login; once loaded, re-enabling hot-reloads in <100 ms), and toggleable anytime in the UI.
  2. **Sway / Hyprland / Niri / KDE Plasma 6:** Thin GJS `gtk4-layer-shell` (`Layer.OVERLAY`, `KeyboardMode.NONE`) script subscribing to the same daemon state stream.
  3. **Zero-Install Immediate Fallback:** `XAyatanaLabel` on the top panel tray icon (works immediately on Ubuntu 26.04 with zero relogin and zero focus steal).

---

### 3.5 Secure Secret Storage & Modular Control API

- **Secret resolution order (`src/core/secrets.ts`):**
  1. `process.env.ELEVENLABS_API_KEY` (override for dev/CI/headless; UI shows source = `env`).
  2. `Bun.secrets` (`service: "dev.openscribe.app"`, `name: "elevenlabs-api-key"`) → native `libsecret` → GNOME Keyring / KWallet / KeePassXC (`org.freedesktop.secrets`).
  3. Fallback `0600` file (`~/.config/openscribe/secrets.json` inside `0700` dir) if Secret Service is unavailable.
- **Modular Control API (`src/api/server.ts` + `src/ctl.ts`):**
  - `GET /api/v1/state` — current state, interim text, last transcript, audio level, metrics, capabilities.
  - `GET /api/v1/devices` — live probed audio backend & microphone list (with default marker).
  - `GET/PATCH /api/v1/config` — modular hotkeys, microphone, model, commit strategy, injection backend.
  - `GET/PUT/DELETE /api/v1/secrets/elevenlabs` — save/clear API key securely without ever echoing the raw secret back.
  - `POST /api/v1/action/:name` — `ptt-start`, `ptt-end`, `trigger-down`, `trigger-up`, `handsfree-start`, `handsfree-stop`, `handsfree-toggle`, `stop`, `pause`, `resume`, `toggle-pause`, `cancel`, `open-ui`, `quit`.
  - `WS /ws` — real-time state, audio RMS meter, partial/final transcripts, and log stream for the Mini UI, GNOME OSD extension, and third-party integrations.
  - `openscribe-ctl` CLI (`$XDG_RUNTIME_DIR/openscribe.runtime.json` token-authenticated local HTTP) for zero-overhead local scripting & WM keybind integration.
