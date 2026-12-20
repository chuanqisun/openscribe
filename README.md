# OpenScribe

Lightweight speech-to-text dictation for Linux (Wayland & X11), powered by **ElevenLabs Scribe v3 Live**.

- Designed for Linux
- Push-to-talk or hands-free listening
- Multi-speaker diarization & background speaker filtering
- Mid-sentence language switching
- System tray integration

## Screenshot

<p>
  <img src="./assets/screenshot.webp" alt="OpenScribe interface" width="800" />
</p>

## Install

### Requirements

- Linux (`x64` or `arm64`, Wayland or X11)
- An [ElevenLabs](https://elevenlabs.io/) API key
- `gjs`, WebKitGTK, and PipeWire / PulseAudio / ALSA _(preinstalled on most Linux desktops)_

### One-line install

```bash
curl -fsSL https://raw.githubusercontent.com/chuanqisun/openscribe/master/scripts/install.sh | bash
```

- **Update:** re-run the same command (preserves your settings and API key)
- **Start on login:** pipe to `bash -s -- --autostart` (or toggle it in the app)
- **From source:** pipe to `bash -s -- --from-source` _(requires `git`, `gcc`, and `bun`)_
- **Better Wayland scaling (optional, Ubuntu):** `sudo apt install gir1.2-webkit-6.0`

## Usage

1. Open **OpenScribe** from your app menu (or run `openscribe --open-ui`).
2. Enter your **ElevenLabs API key** and click **Save** (stored in your OS keyring, or via `ELEVENLABS_API_KEY`).
3. Configure **Dictation** options in the window or system tray menu: **Speakers** (`Only me` by default, `Everyone`, `Everyone + Names`), **Language** (primary, optional secondary, and mid-sentence switching), **Flush Mode**, and **Fillers** (`Strip` by default, or `Verbatim`).
4. In **Setup**, choose your **Mic**, **Shortcut**, **Hold delay** (`100 ms`–`2 s`), and optional toggles (**Keyboards** for global hotkeys across all keyboards, **GNOME OSD** floating live preview pill — pre-installed automatically on GNOME with zero `sudo`, and **Autostart**).

### Controls

| Action              | Default                       | Tray Indicator      |
| :------------------ | :---------------------------- | :------------------ |
| **Hands-Free**      | Tap `Super + V`               | Blue                |
| **Push-to-Talk**    | Hold `Super + V` *(> 500 ms)* | Red                 |
| **Stop Hands-Free** | `Escape` or `Super + V`       | Purple _(flushing)_ |
| **Pause / Resume**  | Middle-click tray icon        | Gray                |

Audio capture starts immediately when `Super + V` is pressed; releasing early stays in hands-free mode, while continuing to hold `V` past the hold delay automatically switches to push-to-talk (release to commit). Shortcuts and hold delay are editable in the UI. Closing the window keeps OpenScribe running in the system tray.

## Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/chuanqisun/openscribe/master/scripts/uninstall.sh | bash
```

Pipe to `bash -s -- --purge` to also delete saved settings in `~/.config/openscribe`.

---

## Development

See [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md) and [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Why

> _Speak, freely._

<p>
  <img src="./assets/openscribe-art.webp" alt="Robot taking notes" width="800" />
</p>
