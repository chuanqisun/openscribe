#!/usr/bin/env bash
set -euo pipefail

# OpenScribe one-line Linux installer & updater (zero sudo required).
# - Default: downloads the latest prebuilt single executable from GitHub Releases
#   (zero git/gcc/bun required), shows download progress, verifies SHA256, and
#   replaces the previous binary in place with zero leftover old binaries.
# - Pass `--from-source` to install/update directly from git source.
# - Re-running updates in place while preserving user config, OS keyring secrets,
#   and existing autostart preference.

GITHUB_REPO="${OPENSCRIBE_GITHUB_REPO:-chuanqisun/openscribe}"
REPO_URL="${OPENSCRIBE_REPO:-https://github.com/${GITHUB_REPO}.git}"
BRANCH="${OPENSCRIBE_BRANCH:-master}"
DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME}/.config}"
APP_DIR="${OPENSCRIBE_DIR:-${DATA_HOME}/openscribe}"
BIN_DIR="${HOME}/.local/bin"
APPS_DIR="${DATA_HOME}/applications"
ICONS_DIR="${DATA_HOME}/icons/hicolor/scalable/apps"
AUTOSTART_DIR="${CONFIG_HOME}/autostart"

ENABLE_AUTOSTART=0
FROM_SOURCE=0
TARGET_VERSION="latest"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --autostart)
      ENABLE_AUTOSTART=1
      shift
      ;;
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --version)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "Error: --version requires a release tag (e.g. --version v1.0.0)." >&2
        exit 1
      fi
      TARGET_VERSION="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: install.sh [--autostart] [--version <tag>] [--from-source]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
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

require_cmd gjs "Install gjs (e.g. sudo apt install gjs) and re-run."

if ! command -v pw-record >/dev/null 2>&1 && \
   ! command -v parecord >/dev/null 2>&1 && \
   ! command -v arecord >/dev/null 2>&1; then
  echo "Warning: No supported audio recorder found (pw-record, parecord, or arecord)." >&2
fi

is_installed_daemon_running() {
  local bin_real=""
  if [[ -e "${BIN_DIR}/openscribe" ]]; then
    bin_real="$(readlink -f "${BIN_DIR}/openscribe" 2>/dev/null || true)"
  fi
  if [[ -n "${bin_real}" ]]; then
    local p
    for p in /proc/[0-9]*/exe; do
      if [[ "$(readlink -f "${p}" 2>/dev/null || true)" == "${bin_real}" ]]; then
        return 0
      fi
    done
  fi
  pgrep -f "${APP_DIR}/src/daemon.ts" >/dev/null 2>&1
}

stop_installed_daemon() {
  if [[ -x "${BIN_DIR}/openscribe-ctl" ]]; then
    "${BIN_DIR}/openscribe-ctl" quit >/dev/null 2>&1 || true
  fi
  local i
  for i in $(seq 1 20); do
    is_installed_daemon_running || return 0
    sleep 0.1
  done
  pkill -f "${APP_DIR}/src/daemon.ts" >/dev/null 2>&1 || true
  if [[ -e "${BIN_DIR}/openscribe" ]]; then
    local bin_real p pid
    bin_real="$(readlink -f "${BIN_DIR}/openscribe" 2>/dev/null || true)"
    for p in /proc/[0-9]*/exe; do
      if [[ "$(readlink -f "${p}" 2>/dev/null || true)" == "${bin_real}" ]]; then
        pid="${p#/proc/}"
        pid="${pid%/exe}"
        kill "${pid}" >/dev/null 2>&1 || true
      fi
    done
  fi
}

restart_if_needed() {
  local was_running="$1"
  if [[ "${was_running}" -eq 1 ]]; then
    echo "Restarting OpenScribe daemon..."
    nohup "${BIN_DIR}/openscribe" >/dev/null 2>&1 </dev/null &
    disown >/dev/null 2>&1 || true
  fi
}

print_summary() {
  local version="$1"
  local action_word="$2"
  echo ""
  echo "OpenScribe (${version}) ${action_word} successfully!"
  echo "  Launch:    openscribe --open-ui   (or search 'OpenScribe' in your app menu)"
  echo "  Uninstall: curl -fsSL https://raw.githubusercontent.com/${GITHUB_REPO}/${BRANCH}/scripts/uninstall.sh | bash"
  if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
    echo ""
    echo "Note: Add ${BIN_DIR} to your PATH to run 'openscribe' directly from a terminal:"
    echo "  export PATH=\"\${HOME}/.local/bin:\${PATH}\""
  fi
}

install_from_release() {
  require_cmd curl "Install curl (e.g. sudo apt install curl) and re-run."
  require_cmd tar "Install tar and re-run."

  local arch
  case "$(uname -m)" in
    x86_64|amd64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *)
      echo "Error: No prebuilt binary for architecture '$(uname -m)'. Re-run with --from-source." >&2
      exit 1
      ;;
  esac

  local base_url asset_name download_url sums_url
  asset_name="openscribe-linux-${arch}.tar.gz"
  if [[ -n "${OPENSCRIBE_BINARY_URL:-}" ]]; then
    download_url="${OPENSCRIBE_BINARY_URL}"
    sums_url="${OPENSCRIBE_CHECKSUMS_URL:-}"
  elif [[ "${TARGET_VERSION}" == "latest" ]]; then
    base_url="https://github.com/${GITHUB_REPO}/releases/latest/download"
    download_url="${base_url}/${asset_name}"
    sums_url="${base_url}/SHA256SUMS.txt"
  else
    base_url="https://github.com/${GITHUB_REPO}/releases/download/${TARGET_VERSION}"
    download_url="${base_url}/${asset_name}"
    sums_url="${base_url}/SHA256SUMS.txt"
  fi

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR}"' EXIT

  local archive="${TMP_DIR}/${asset_name}"
  echo "Downloading OpenScribe (${TARGET_VERSION}, linux-${arch})..."
  if ! curl -fL --progress-bar -o "${archive}" "${download_url}"; then
    echo "" >&2
    echo "Error: Could not download ${download_url}" >&2
    echo "Hint: If no release is published yet, install from source with: --from-source" >&2
    exit 1
  fi

  # Verify SHA256 checksum when SHA256SUMS.txt is published alongside the release.
  if [[ -n "${sums_url}" ]] && command -v sha256sum >/dev/null 2>&1; then
    local sums_file="${TMP_DIR}/SHA256SUMS.txt"
    if curl -fsSL -o "${sums_file}" "${sums_url}" 2>/dev/null; then
      local expected actual
      expected="$(awk -v f="${asset_name}" '$2 == f || $2 == ("*" f) { print $1; exit }' "${sums_file}")"
      if [[ -n "${expected}" ]]; then
        actual="$(sha256sum "${archive}" | awk '{ print $1 }')"
        if [[ "${actual}" != "${expected}" ]]; then
          echo "Error: SHA256 mismatch for ${asset_name} (expected ${expected}, got ${actual})." >&2
          exit 1
        fi
        echo "Verified SHA256 checksum."
      fi
    fi
  fi

  tar -xzf "${archive}" -C "${TMP_DIR}"
  rm -f "${archive}"
  if [[ ! -f "${TMP_DIR}/openscribe" ]]; then
    echo "Error: Release archive did not contain the 'openscribe' binary." >&2
    exit 1
  fi
  chmod 755 "${TMP_DIR}/openscribe"

  local is_update=0 was_running=0
  if [[ -e "${BIN_DIR}/openscribe" || -d "${APP_DIR}" ]]; then
    is_update=1
  fi
  if is_installed_daemon_running; then
    was_running=1
    stop_installed_daemon
  fi

  mkdir -p "${BIN_DIR}"
  # Atomic in-place swap: never leaves old binaries behind.
  mv -f "${TMP_DIR}/openscribe" "${BIN_DIR}/openscribe"

  # If migrating from an older git source install, remove the stale repo clone
  # (user settings in ~/.config/openscribe and OS keyring are untouched).
  if [[ -d "${APP_DIR}/.git" ]]; then
    rm -rf "${APP_DIR}"
  fi

  if [[ "${ENABLE_AUTOSTART}" -eq 1 ]]; then
    "${BIN_DIR}/openscribe" install --autostart
  else
    "${BIN_DIR}/openscribe" install
  fi

  restart_if_needed "${was_running}"

  local version action_word="installed"
  version="$("${BIN_DIR}/openscribe" --version 2>/dev/null || echo "${TARGET_VERSION}")"
  if [[ "${is_update}" -eq 1 ]]; then
    action_word="updated"
  fi
  print_summary "${version}" "${action_word}"
}

find_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
  elif [[ -x "${HOME}/.bun/bin/bun" ]]; then
    echo "${HOME}/.bun/bin/bun"
  else
    return 1
  fi
}

install_from_source() {
  require_cmd git "Install git (e.g. sudo apt install git) and re-run."
  require_cmd gcc "Install gcc (e.g. sudo apt install gcc) and re-run."

  local bun_bin
  if ! bun_bin="$(find_bun)"; then
    echo "Installing Bun runtime..."
    require_cmd curl "Install curl or Bun (https://bun.sh) first."
    curl -fsSL https://bun.sh/install | bash
    bun_bin="$(find_bun)" || {
      echo "Error: Bun installation completed but 'bun' was not found." >&2
      exit 1
    }
  fi

  mkdir -p "${DATA_HOME}" "${BIN_DIR}" "${APPS_DIR}" "${ICONS_DIR}"

  local was_running=0 is_update=0
  if is_installed_daemon_running; then
    was_running=1
  fi

  if [[ -d "${APP_DIR}/.git" ]]; then
    is_update=1
    echo "Updating OpenScribe in ${APP_DIR}..."
    git -C "${APP_DIR}" fetch --depth 1 "${REPO_URL}" "${BRANCH}"
    git -C "${APP_DIR}" reset --hard FETCH_HEAD
    git -C "${APP_DIR}" clean -fd -e dist
  else
    # If migrating from a single-binary install, remove extracted runtime dir cleanly.
    if [[ -d "${APP_DIR}/runtime" && ! -d "${APP_DIR}/.git" ]]; then
      is_update=1
      rm -rf "${APP_DIR}"
    elif [[ -e "${APP_DIR}" ]]; then
      echo "Error: ${APP_DIR} exists and is not a git repository. Remove it first or set OPENSCRIBE_DIR." >&2
      exit 1
    fi
    echo "Cloning OpenScribe into ${APP_DIR}..."
    git clone --depth 1 --branch "${BRANCH}" "${REPO_URL}" "${APP_DIR}"
  fi

  echo "Building openscribe-inputd..."
  mkdir -p "${APP_DIR}/dist"
  local tmp_bin="${APP_DIR}/dist/openscribe-inputd.tmp.$$"
  gcc -O2 -Wall -Wextra -o "${tmp_bin}" "${APP_DIR}/native/inputd/openscribe-inputd.c"
  mv -f "${tmp_bin}" "${APP_DIR}/dist/openscribe-inputd"
  chmod +x "${APP_DIR}/scripts/"*.sh

  if [[ "${was_running}" -eq 1 ]]; then
    stop_installed_daemon
  fi

  # Replace any old compiled binary cleanly with lightweight source launcher.
  cat > "${BIN_DIR}/openscribe.tmp.$$" <<EOF
#!/usr/bin/env bash
set -euo pipefail
BUN_BIN="\$(command -v bun 2>/dev/null || echo "${bun_bin}")"
exec "\${BUN_BIN}" "${APP_DIR}/src/daemon.ts" "\$@"
EOF
  chmod 755 "${BIN_DIR}/openscribe.tmp.$$"
  mv -f "${BIN_DIR}/openscribe.tmp.$$" "${BIN_DIR}/openscribe"

  if [[ "${ENABLE_AUTOSTART}" -eq 1 ]]; then
    "${BIN_DIR}/openscribe" install --autostart
  else
    "${BIN_DIR}/openscribe" install
  fi

  restart_if_needed "${was_running}"

  local version action_word="installed"
  version="$("${BIN_DIR}/openscribe" --version 2>/dev/null || echo "dev")"
  if [[ "${is_update}" -eq 1 ]]; then
    action_word="updated"
  fi
  print_summary "${version}" "${action_word}"
}

if [[ "${FROM_SOURCE}" -eq 1 ]]; then
  install_from_source
else
  install_from_release
fi
