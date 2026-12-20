# OpenScribe Development Guide

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the complete system architecture, Wayland/GNOME 50 findings, and subsystem trade-offs.

## Local Dev Loop (<1s Iteration)

Zero runtime npm packages, zero `node:*` imports, zero `systemd` units — runs directly on **Bun**, **PipeWire**, **GJS + WebKitGTK**, and stock **gcc**:

```bash
# Run automated test suite (state machine, ElevenLabs WS, speaker lock, live PipeWire, keyring)
bun test

# Type-check all TypeScript sources & tests
bunx tsc --noEmit

# Start daemon + tray + auto-built inputd + Mini UI (live <50ms UI HMR)
bun run dev

# Auto-restart daemon on backend TypeScript edits
bun run dev:watch
```

### Useful Scripts

```bash
bun run start           # Daemon + tray + inputd (UI opens on-demand from tray)
bun run start:headless  # Daemon only (no tray, no inputd)
bun run build:inputd    # Compile 31 KB zero-dependency C99 dist/openscribe-inputd (<300ms)
bun run build:release   # Compile self-contained single executable dist/openscribe
bun run reload:osd      # Hot-reload shell/gnome-osd/osd.js + stylesheet.css (<100ms)
bun run ctl status      # Inspect live daemon & grabbed keyboards
bun run ctl devices     # List probed audio devices
bun run ctl open-ui     # Open/focus single-instance Mini UI window
```

## Release Workflow (Single-Executable GitHub Releases)

Releases are initiated from [package.json](../package.json) using `bun pm version`, which bumps `"version"`, commits the change, and creates an annotated `vX.Y.Z` git tag. Pushing a `v*` tag automatically triggers [.github/workflows/release.yml](../.github/workflows/release.yml) to build and publish standalone Linux single executables for both `linux-x64` (`ubuntu-latest`) and `linux-arm64` (`ubuntu-24.04-arm`).

### Cutting a Release

1. Add a `## vX.Y.Z` section to [CHANGELOG.md](../CHANGELOG.md) and commit your working tree changes (`bun pm version` requires a clean git working tree; the release workflow extracts the matching changelog section automatically for the GitHub Release notes, falling back to auto-generated notes if omitted).
2. Bump the version and create the release commit + `vX.Y.Z` tag via Bun, then push the branch and tag:
   ```bash
   # Preview the next version without writing or tagging (optional)
   bun pm version patch --dry-run

   # Bump package.json, commit, and create annotated tag vX.Y.Z
   bun pm version patch   # or: minor | major | prerelease --preid beta | <x.y.z>

   # Push the release commit and its annotated tag to trigger GitHub Actions
   git push origin master --follow-tags
   ```
3. GitHub Actions (`Release` workflow) will:
   - Run `bun test` and `bunx tsc --noEmit` on both `x64` and `arm64`.
   - Build native `dist/openscribe-inputd` + compile `src/release-entry.ts` via `scripts/build-release.sh --tarball`, embedding all runtime assets (`openscribe-inputd`, `shell/*.gjs`, `shell/gnome-osd/*`, `assets/icons/*.svg`, `scripts/*.sh`) and baking `vX.Y.Z (<short-sha>)` into `--version` and the Mini UI footer.
   - Smoke-test each extracted single binary from `/tmp` in an isolated `HOME`.
   - Generate `SHA256SUMS.txt` and publish `openscribe-linux-x64.tar.gz`, `openscribe-linux-arm64.tar.gz`, and `SHA256SUMS.txt` to the GitHub Release.
4. You can also re-run or publish an existing release manually via **Actions → Release → Run workflow** (`workflow_dispatch`, providing the `vX.Y.Z` tag).

### Building & Testing a Single Executable Locally

```bash
# Build dist/openscribe + dist/openscribe-linux-<arch>.tar.gz for this machine
OPENSCRIBE_VERSION="v1.0.0 ($(git rev-parse --short HEAD))" ./scripts/build-release.sh --tarball

# Verify standalone execution outside the repo
./dist/openscribe --version
./dist/openscribe ctl --help
```

## Standalone Setup Scripts

The Mini UI invokes these same scripts directly; you can also run them from a terminal during development:

```bash
# Reversible udev uaccess rule (/etc/udev/rules.d/70-openscribe.rules, no systemd)
./scripts/install-input-access.sh
./scripts/uninstall-input-access.sh

# Register desktop entry, icon, openscribe-ctl shim, and GNOME OSD (zero sudo)
bun src/daemon.ts install

# Inspect accessible vs permission-denied keyboards without grabbing
./dist/openscribe-inputd --dry-probe
```

## Testing the User Installer Locally

You can test both the single-binary release path and `--from-source` safely in an isolated temporary `HOME` without touching your real `~/.local` or `~/.config`:

```bash
# Test --from-source install & uninstall (unset DBUS_SESSION_BUS_ADDRESS to avoid touching live GNOME gsettings)
TMP_HOME="$(mktemp -d)"
env -u DBUS_SESSION_BUS_ADDRESS HOME="$TMP_HOME" OPENSCRIBE_REPO="$PWD" ./scripts/install.sh --from-source --autostart
env -u DBUS_SESSION_BUS_ADDRESS HOME="$TMP_HOME" ./scripts/uninstall.sh --purge
rm -rf "$TMP_HOME"

# Test single-binary release install against a locally built tarball
./scripts/build-release.sh --tarball
TMP_HOME="$(mktemp -d)"
env -u DBUS_SESSION_BUS_ADDRESS HOME="$TMP_HOME" OPENSCRIBE_BINARY_URL="file://$PWD/dist/openscribe-linux-x64.tar.gz" \
  ./scripts/install.sh --autostart
env -u DBUS_SESSION_BUS_ADDRESS HOME="$TMP_HOME" ./scripts/uninstall.sh --purge
rm -rf "$TMP_HOME"
```
