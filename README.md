# OpenScribe

Lightweight, modern Linux Wayland speech-to-text dictation daemon powered by **ElevenLabs Scribe v3 Live (`scribe_v3_live`)**.

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the complete architecture, GNOME 50 / Wayland findings, and trade-offs.

## Quickstart (Stateless, Zero `systemd` Required)

Runs directly out of this directory with **Bun 1.4+**, **PipeWire**, **GJS**, and stock **gcc**:

```bash
# 1. Run tests
bun test

# 2. Launch OpenScribe (auto-builds & starts inputd + pure D-Bus tray + Mini UI with live HMR)
bun run dev
```

Other handy commands:

```bash
bun run dev:watch       # Auto-restart daemon on backend TS edits
bun run start           # Background daemon + tray + inputd (UI opens on-demand from tray)
bun run ctl status      # Inspect live daemon & keyboard grab status
bun run ctl devices     # List probed PipeWire microphones
bun run ctl open-ui     # Open on-demand WebKitGTK Mini UI (0 MB RAM when closed)
```

## Global Hotkeys (`Super+V` / `Super+Double-V` / `Escape`) & Keyboard Access

`bun run dev` automatically builds and spawns `dist/openscribe-inputd`, which intercepts `Super+V` before GNOME sees it (preventing `<Super>v` notification tray and Activities Overview via `KEY_F24`), grabs `Escape` only while in Hands-Free mode, and types committed text via `/dev/uinput`.

- **No `systemd` service is required.**
- Keyboards that already have user ACLs (e.g. `Dygma Raise Keyboard`) work immediately with **zero installation**.
- To also intercept built-in laptop keyboards or virtual remappers like **`KMonad output`** (`/dev/input/event*` owned by `root:input`), install the reversible 2-line `uaccess` udev rule (applies instantaneously, no logout, no `input` group, no `systemd` daemon):

```bash
./scripts/install-input-access.sh      # Install reversible 2-line udev uaccess rule
./scripts/uninstall-input-access.sh    # Remove rule & restore default kernel ACLs
```

## Optional Modern GNOME 50 Enhancements

1. **Floating Click-Through OSD Pill** (non-focus-stealing live interim captions over fullscreen apps on GNOME 48–50 Wayland):
   ```bash
   ./scripts/install-gnome-osd.sh
   ./scripts/uninstall-gnome-osd.sh
   ```
   *(Without it, OpenScribe automatically uses top-bar `XAyatanaLabel` status text with zero focus steal.)*
2. **GTK 4 + Libadwaita + WebKit 6.0 Fractional Scaling** (optional 70 KB Ubuntu package; `shell/webview.gjs` automatically upgrades from GTK 3 / WebKit2 4.1 when present):
   ```bash
   sudo apt install gir1.2-webkit-6.0
   ```
