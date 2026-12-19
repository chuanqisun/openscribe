#!/usr/bin/env bash
set -euo pipefail

# OpenScribe one-line user-space installer & updater (zero sudo required).
# Idempotent: re-running always updates to the latest version while preserving
# user settings (~/.config/openscribe), OS keyring secrets, and autostart choice.

REPO_URL="${OPENSCRIBE_REPO:-https://github.com/chuanqisun/openscribe.git}"
BRANCH="${OPENSCRIBE_BRANCH:-master}"
DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME}/.config}"
APP_DIR="${OPENSCRIBE_DIR:-${DATA_HOME}/openscribe}"
BIN_DIR="${HOME}/.local/bin"
APPS_DIR="${DATA_HOME}/applications"
ICONS_DIR="${DATA_HOME}/icons/hicolor/scalable/apps"
AUTOSTART_DIR="${CONFIG_HOME}/autostart"

ENABLE_AUTOSTART=0
for arg in "$@"; do
  case "${arg}" in
    --autostart) ENABLE_AUTOSTART=1 ;;
    -h|--help)
      echo "Usage: install.sh [--autostart]"
      exit 0
      ;;
    *)
      echo "Unknown option: ${arg}" >&2
      exit 1
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: '$1' is required. $2" >&2
    exit 1
  fi
}

require_cmd git "Install git (e.g. sudo apt install git) and re-run."
require_cmd gcc "Install gcc (e.g. sudo apt install gcc) and re-run."
require_cmd gjs "Install gjs (e.g. sudo apt install gjs) and re-run."

if ! command -v pw-record >/dev/null 2>&1 && \
   ! command -v parecord >/dev/null 2>&1 && \
   ! command -v arecord >/dev/null 2>&1; then
  echo "Warning: No supported audio recorder found (pw-record, parecord, or arecord)." >&2
fi

find_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
  elif [[ -x "${HOME}/.bun/bin/bun" ]]; then
    echo "${HOME}/.bun/bin/bun"
  else
    return 1
  fi
}

if ! BUN_BIN="$(find_bun)"; then
  echo "Installing Bun runtime..."
  require_cmd curl "Install curl or Bun (https://bun.sh) first."
  curl -fsSL https://bun.sh/install | bash
  BUN_BIN="$(find_bun)" || {
    echo "Error: Bun installation completed but 'bun' was not found." >&2
    exit 1
  }
fi

mkdir -p "${DATA_HOME}" "${BIN_DIR}" "${APPS_DIR}" "${ICONS_DIR}"

WAS_RUNNING=0
if pgrep -f "${APP_DIR}/src/daemon.ts" >/dev/null 2>&1; then
  WAS_RUNNING=1
fi

IS_UPDATE=0
if [[ -d "${APP_DIR}/.git" ]]; then
  IS_UPDATE=1
  echo "Updating OpenScribe in ${APP_DIR}..."
  # Fetch latest commit directly and hard-reset (safe for shallow --depth 1 clones & history rewrites;
  # user config and secrets live in ~/.config/openscribe and OS keyring, never in APP_DIR).
  git -C "${APP_DIR}" fetch --depth 1 "${REPO_URL}" "${BRANCH}"
  git -C "${APP_DIR}" reset --hard FETCH_HEAD
  git -C "${APP_DIR}" clean -fd -e dist
else
  if [[ -e "${APP_DIR}" ]]; then
    echo "Error: ${APP_DIR} exists and is not a git repository. Remove it first or set OPENSCRIBE_DIR." >&2
    exit 1
  fi
  echo "Cloning OpenScribe into ${APP_DIR}..."
  git clone --depth 1 --branch "${BRANCH}" "${REPO_URL}" "${APP_DIR}"
fi

echo "Building openscribe-inputd..."
mkdir -p "${APP_DIR}/dist"
TMP_BIN="${APP_DIR}/dist/openscribe-inputd.tmp.$$"
gcc -O2 -Wall -Wextra -o "${TMP_BIN}" "${APP_DIR}/native/inputd/openscribe-inputd.c"
mv -f "${TMP_BIN}" "${APP_DIR}/dist/openscribe-inputd"
chmod +x "${APP_DIR}/scripts/"*.sh

cat > "${BIN_DIR}/openscribe" <<EOF
#!/usr/bin/env bash
set -euo pipefail
BUN_BIN="\$(command -v bun 2>/dev/null || echo "${BUN_BIN}")"
exec "\${BUN_BIN}" "${APP_DIR}/src/daemon.ts" "\$@"
EOF
chmod +x "${BIN_DIR}/openscribe"

cat > "${BIN_DIR}/openscribe-ctl" <<EOF
#!/usr/bin/env bash
set -euo pipefail
BUN_BIN="\$(command -v bun 2>/dev/null || echo "${BUN_BIN}")"
exec "\${BUN_BIN}" "${APP_DIR}/src/ctl.ts" "\$@"
EOF
chmod +x "${BIN_DIR}/openscribe-ctl"

cp "${APP_DIR}/assets/icons/openscribe.svg" "${ICONS_DIR}/openscribe.svg"

cat > "${APPS_DIR}/openscribe.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=OpenScribe
GenericName=Speech-to-Text Dictation
Comment=Push-to-Talk & Hands-Free speech-to-text dictation for Linux Wayland
Keywords=dictation;speech;voice;stt;microphone;transcription;scribe;
Exec=${BIN_DIR}/openscribe --open-ui
Icon=openscribe
Terminal=false
Categories=Utility;
StartupNotify=true
SingleMainWindow=true
StartupWMClass=dev.openscribe.MiniUI
EOF

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${APPS_DIR}" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "${DATA_HOME}/icons/hicolor" >/dev/null 2>&1 || true
fi

if [[ "${ENABLE_AUTOSTART}" -eq 1 ]]; then
  mkdir -p "${AUTOSTART_DIR}"
  cat > "${AUTOSTART_DIR}/openscribe.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=OpenScribe
Comment=Speech-to-text dictation daemon
Exec=${BIN_DIR}/openscribe
Icon=openscribe
Terminal=false
X-GNOME-Autostart-enabled=true
EOF
  echo "Enabled autostart on login (${AUTOSTART_DIR}/openscribe.desktop)."
fi

if [[ "${WAS_RUNNING}" -eq 1 ]]; then
  echo "Restarting running OpenScribe daemon..."
  "${BIN_DIR}/openscribe-ctl" quit >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    pgrep -f "${APP_DIR}/src/daemon.ts" >/dev/null 2>&1 || break
    sleep 0.1
  done
  pkill -f "${APP_DIR}/src/daemon.ts" >/dev/null 2>&1 || true
  nohup "${BIN_DIR}/openscribe" >/dev/null 2>&1 </dev/null &
  disown >/dev/null 2>&1 || true
fi

VERSION="$(git -C "${APP_DIR}" rev-parse --short HEAD 2>/dev/null || echo "unknown")"
ACTION_WORD="installed"
if [[ "${IS_UPDATE}" -eq 1 ]]; then
  ACTION_WORD="updated"
fi

echo ""
echo "OpenScribe (${VERSION}) ${ACTION_WORD} successfully!"
echo "  Launch:    openscribe --open-ui   (or search 'OpenScribe' in your app menu)"
echo "  Uninstall: ${APP_DIR}/scripts/uninstall.sh"
if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  echo ""
  echo "Note: Add ${BIN_DIR} to your PATH to run 'openscribe' directly from a terminal:"
  echo "  export PATH=\"\${HOME}/.local/bin:\${PATH}\""
fi
