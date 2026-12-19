# OpenScribe Development Guide

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the complete system architecture, Wayland/GNOME 50 findings, and subsystem trade-offs.

## Local Dev Loop (<1s Iteration)

Zero runtime npm packages, zero `node:*` imports, zero `systemd` units — runs directly on **Bun**, **PipeWire**, **GJS + WebKitGTK**, and stock **gcc**:

```bash
# Run automated test suite (state machine, ElevenLabs WS, speaker lock, live PipeWire, keyring)
bun test

# Start daemon + tray + auto-built inputd + Mini UI (live <50ms UI HMR)
bun run dev

# Auto-restart daemon on backend TypeScript edits
bun run dev:watch
```

### Useful Scripts

```bash
bun run start           # Daemon + tray + inputd (UI opens on-demand from tray)
bun run start:headless  # Daemon only (no tray, no inputd)
bun run build:inputd    # Compile 27 KB zero-dependency C99 dist/openscribe-inputd (<250ms)
bun run reload:osd      # Hot-reload shell/gnome-osd/osd.js + stylesheet.css (<100ms)
bun run ctl status      # Inspect live daemon & grabbed keyboards
bun run ctl devices     # List probed audio devices
bun run ctl open-ui     # Open/focus single-instance Mini UI window
```

## Standalone Setup Scripts

The Mini UI invokes these same scripts directly; you can also run them from a terminal during development:

```bash
# Reversible udev uaccess rule (/etc/udev/rules.d/70-openscribe.rules, no systemd, no relogin)
./scripts/install-input-access.sh
./scripts/uninstall-input-access.sh

# GNOME Shell 48–50 floating OSD extension symlink (~/.local/share/gnome-shell/extensions)
./scripts/install-gnome-osd.sh
./scripts/uninstall-gnome-osd.sh

# Inspect accessible vs permission-denied keyboards without grabbing
./dist/openscribe-inputd --dry-probe
```

## Testing the User Installer Locally

You can test `scripts/install.sh` and `scripts/uninstall.sh` safely in an isolated temporary `HOME` without touching your real `~/.local`:

```bash
TMP_HOME="$(mktemp -d)"
HOME="$TMP_HOME" OPENSCRIBE_REPO="$PWD" ./scripts/install.sh --autostart
HOME="$TMP_HOME" ./scripts/uninstall.sh --purge
rm -rf "$TMP_HOME"
```
