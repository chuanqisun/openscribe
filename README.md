# OpenScribe

Lightweight speech-to-text dictation for Linux (Wayland & X11), powered by **ElevenLabs Scribe v3 Live**.

- Designed for Linux
- Push to talk or hands-free listening
- Filter out background speakers
- System tray integration

## Screenshot

<p>
  <img src="./assets/screenshot.png" alt="OpenScribe interface" width="800" />
</p>

## Install

Downloads a self-contained single executable from GitHub Releases (`linux-x64` / `linux-arm64`) — no `git`, `gcc`, `bun`, `sudo`, or `systemd` required (uses preinstalled `gjs`, WebKitGTK, and PipeWire/PulseAudio/ALSA on Ubuntu GNOME).

```bash
curl -fsSL https://raw.githubusercontent.com/chuanqisun/openscribe/master/scripts/install.sh | bash
```

To also start OpenScribe automatically in the tray on login:

```bash
curl -fsSL https://raw.githubusercontent.com/chuanqisun/openscribe/master/scripts/install.sh | bash -s -- --autostart
```

Re-running the install command updates OpenScribe in place while preserving your settings and API key (and restarts the running daemon automatically). Pass `--from-source` to install directly from `master` using `git`, `gcc`, and `bun`.

_(Optional)_ For crisp Wayland fractional scaling with GTK 4 + Libadwaita + WebKit 6.0 on Ubuntu:

```bash
sudo apt install gir1.2-webkit-6.0
```

## Usage

1. Open **OpenScribe** from your application menu, or run:
   ```bash
   openscribe --open-ui
   ```
2. Paste your **ElevenLabs API key** and click **Save** (stored securely in your OS keyring, with `0600` file fallback and `ELEVENLABS_API_KEY` env override).
3. Choose your **Microphone**, **Language** (defaults to English), and optional **Speaker Lock** (diarizes and transcribes only the first speaker).
4. Optional integrations built right into the config window:
   - **Keyboards → Install**: enables global hotkeys across all keyboards (including built-in laptop keyboards and KMonad) via a reversible `uaccess` udev rule — takes effect immediately with no relogin.
   - **GNOME OSD → Install**: enables a click-through bottom floating pill showing live interim text (activates automatically on next GNOME login; top-bar tray preview works immediately).
   - **Autostart → Start on login**: toggles `~/.config/autostart/openscribe.desktop` directly from the UI (equivalent to `--autostart`).

### Controls

| Action                   | Default                                     | Indicator Color       |
| :----------------------- | :------------------------------------------ | :-------------------- |
| **Push-to-Talk**         | Hold `Super + V`                            | Red                   |
| **Hands-Free Listening** | Double-tap `Super + V`                      | Blue                  |
| **Stop Hands-Free**      | `Escape`                                    | Purple while flushing |
| **Pause / Resume**       | Middle-click tray icon (or **Pause** in UI) | Muted gray mic        |

Shortcuts are configurable directly in the UI. Closing the config window keeps OpenScribe running in the system tray with zero webview memory overhead.

## Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/chuanqisun/openscribe/master/scripts/uninstall.sh | bash
```

To also delete saved settings in `~/.config/openscribe`, pass `--purge`:

```bash
curl -fsSL https://raw.githubusercontent.com/chuanqisun/openscribe/master/scripts/uninstall.sh | bash -s -- --purge
```

---

## Development

Looking to hack on OpenScribe, run tests, or read the architecture notes? See [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md) and [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

<p>
  <img src="./assets/openscribe-art.webp" alt="Robot taking notes" width="800" />
</p>
