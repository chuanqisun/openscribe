#!/usr/bin/env bash
set -euo pipefail

# OpenScribe one-line Linux installer & updater (zero sudo required).
# Default: downloads the latest prebuilt single executable from GitHub Releases
# (with progress bar, SHA256 check, atomic swap, and zero leftover old binaries).
# Pass --from-source to install/update directly from git source.

GITHUB_REPO="${OPENSCRIBE_GITHUB_REPO:-chuanqisun/openscribe}"
REPO_URL="${OPENSCRIBE_REPO:-https://github.com/${GITHUB_REPO}.git}"
BRANCH="${OPENSCRIBE_BRANCH:-master}"
DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
APP_DIR="${OPENSCRIBE_DIR:-${DATA_HOME}/openscribe}"
BIN_DIR="${HOME}/.local/bin"

ENABLE_AUTOSTART=0
FROM_SOURCE=0
TARGET_VERSION="latest"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --autostart) ENABLE_AUTOSTART=1; shift ;;
    --from-source) FROM_SOURCE=1; shift ;;
    --version)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: --version requires a release tag (e.g. v1.0.0)." >&2; exit 1; }
      TARGET_VERSION="$2"; shift 2
      ;;
    -h|--help)
      echo "Usage: install.sh [--autostart] [--version <tag>] [--from-source]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "Error: '$1' is required. $2" >&2; exit 1; }
}

require_cmd gjs "Install gjs (e.g. sudo apt install gjs) and re-run."
if ! command -v pw-record >/dev/null 2>&1 && ! command -v parecord >/dev/null 2>&1 && ! command -v arecord >/dev/null 2>&1; then
  echo "Warning: No supported audio recorder found (pw-record, parecord, or arecord)." >&2
fi

find_installed_pids() {
  local bin_real="" p pid
  [[ -e "${BIN_DIR}/openscribe" ]] && bin_real="$(readlink -f "${BIN_DIR}/openscribe" 2>/dev/null || true)"
  if [[ -n "${bin_real}" ]]; then
    for p in /proc/[0-9]*/exe; do
      if [[ "$(readlink -f "${p}" 2>/dev/null || true)" == "${bin_real}" ]]; then
        pid="${p#/proc/}"; echo "${pid%/exe}"
      fi
    done
  fi
  pgrep -f "${APP_DIR}/src/daemon.ts" 2>/dev/null || true
}

is_running() { [[ -n "$(find_installed_pids)" ]]; }

stop_daemon() {
  [[ -x "${BIN_DIR}/openscribe-ctl" ]] && "${BIN_DIR}/openscribe-ctl" quit >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    is_running || return 0
    sleep 0.1
  done
  local pid
  for pid in $(find_installed_pids); do kill "${pid}" >/dev/null 2>&1 || true; done
  sleep 0.2
}

finalize_install() {
  local is_update="$1" was_running="$2"
  if [[ "${ENABLE_AUTOSTART}" -eq 1 ]]; then
    "${BIN_DIR}/openscribe" install --autostart
  else
    "${BIN_DIR}/openscribe" install
  fi

  if [[ "${was_running}" -eq 1 ]]; then
    echo "Restarting OpenScribe daemon..."
    nohup "${BIN_DIR}/openscribe" >/dev/null 2>&1 </dev/null &
    disown >/dev/null 2>&1 || true
  fi

  local version action_word="installed"
  version="$("${BIN_DIR}/openscribe" --version 2>/dev/null || echo "${TARGET_VERSION}")"
  [[ "${is_update}" -eq 1 ]] && action_word="updated"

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
    *) echo "Error: No prebuilt binary for '$(uname -m)'. Re-run with --from-source." >&2; exit 1 ;;
  esac

  local asset="openscribe-linux-${arch}.tar.gz" base_url download_url sums_url=""
  if [[ -n "${OPENSCRIBE_BINARY_URL:-}" ]]; then
    download_url="${OPENSCRIBE_BINARY_URL}"
    sums_url="${OPENSCRIBE_CHECKSUMS_URL:-}"
  else
    if [[ "${TARGET_VERSION}" == "latest" ]]; then
      base_url="https://github.com/${GITHUB_REPO}/releases/latest/download"
    else
      base_url="https://github.com/${GITHUB_REPO}/releases/download/${TARGET_VERSION}"
    fi
    download_url="${base_url}/${asset}"
    sums_url="${base_url}/SHA256SUMS.txt"
  fi

  TMP_DIR="$(mktemp -d)"
  STAGED_BIN="${BIN_DIR}/.openscribe.tmp.$$"
  trap 'rm -rf "${TMP_DIR:-}" "${STAGED_BIN:-}"' EXIT
  local archive="${TMP_DIR}/${asset}"

  echo "Downloading OpenScribe (${TARGET_VERSION}, linux-${arch})..."
  if ! curl -fL --progress-bar -o "${archive}" "${download_url}"; then
    echo -e "\nError: Could not download ${download_url}\nHint: Re-run with --from-source if no release is published yet." >&2
    exit 1
  fi

  if [[ -n "${sums_url}" ]] && command -v sha256sum >/dev/null 2>&1; then
    local sums="${TMP_DIR}/SHA256SUMS.txt"
    if curl -fsSL -o "${sums}" "${sums_url}" 2>/dev/null; then
      local expected actual
      expected="$(awk -v f="${asset}" '$2 == f || $2 == ("*" f) { print $1; exit }' "${sums}")"
      if [[ -n "${expected}" ]]; then
        actual="$(sha256sum "${archive}" | awk '{ print $1 }')"
        [[ "${actual}" == "${expected}" ]] || { echo "Error: SHA256 mismatch for ${asset}." >&2; exit 1; }
        echo "Verified SHA256 checksum."
      fi
    fi
  fi

  tar -xzf "${archive}" -C "${TMP_DIR}"
  rm -f "${archive}"
  [[ -f "${TMP_DIR}/openscribe" ]] || { echo "Error: Archive missing 'openscribe' binary." >&2; exit 1; }
  chmod 755 "${TMP_DIR}/openscribe"

  local is_update=0 was_running=0
  [[ -e "${BIN_DIR}/openscribe" || -d "${APP_DIR}" ]] && is_update=1
  if is_running; then was_running=1; stop_daemon; fi

  mkdir -p "${BIN_DIR}"
  cp "${TMP_DIR}/openscribe" "${STAGED_BIN}"
  chmod 755 "${STAGED_BIN}"
  mv -f "${STAGED_BIN}" "${BIN_DIR}/openscribe"
  [[ -d "${APP_DIR}/.git" ]] && rm -rf "${APP_DIR}"

  finalize_install "${is_update}" "${was_running}"
}

find_bun() {
  command -v bun 2>/dev/null || { [[ -x "${HOME}/.bun/bin/bun" ]] && echo "${HOME}/.bun/bin/bun"; }
}

install_from_source() {
  require_cmd git "Install git (e.g. sudo apt install git) and re-run."
  require_cmd gcc "Install gcc (e.g. sudo apt install gcc) and re-run."

  local bun_bin
  if ! bun_bin="$(find_bun)"; then
    echo "Installing Bun runtime..."
    require_cmd curl "Install curl or Bun (https://bun.sh) first."
    curl -fsSL https://bun.sh/install | bash
    bun_bin="$(find_bun)" || { echo "Error: Bun installed but 'bun' was not found." >&2; exit 1; }
  fi

  mkdir -p "${DATA_HOME}" "${BIN_DIR}"
  local was_running=0 is_update=0
  is_running && was_running=1

  if [[ -d "${APP_DIR}/.git" ]]; then
    is_update=1
    echo "Updating OpenScribe in ${APP_DIR}..."
    git -C "${APP_DIR}" fetch --depth 1 "${REPO_URL}" "${BRANCH}"
    git -C "${APP_DIR}" reset --hard FETCH_HEAD
    git -C "${APP_DIR}" clean -fd -e dist
  else
    if [[ -d "${APP_DIR}/runtime" && ! -d "${APP_DIR}/.git" ]]; then
      is_update=1
      rm -rf "${APP_DIR}"
    elif [[ -e "${APP_DIR}" ]]; then
      echo "Error: ${APP_DIR} exists and is not a git repo. Remove it or set OPENSCRIBE_DIR." >&2
      exit 1
    fi
    echo "Cloning OpenScribe into ${APP_DIR}..."
    git clone --depth 1 --branch "${BRANCH}" "${REPO_URL}" "${APP_DIR}"
  fi

  echo "Building openscribe-inputd..."
  mkdir -p "${APP_DIR}/dist"
  local tmp_in="${APP_DIR}/dist/openscribe-inputd.tmp.$$"
  gcc -O2 -Wall -Wextra -o "${tmp_in}" "${APP_DIR}/native/inputd/openscribe-inputd.c"
  mv -f "${tmp_in}" "${APP_DIR}/dist/openscribe-inputd"
  chmod +x "${APP_DIR}/scripts/"*.sh

  [[ "${was_running}" -eq 1 ]] && stop_daemon

  cat > "${BIN_DIR}/openscribe.tmp.$$" <<EOF
#!/usr/bin/env bash
set -euo pipefail
BUN_BIN="\$(command -v bun 2>/dev/null || echo "${bun_bin}")"
exec "\${BUN_BIN}" "${APP_DIR}/src/daemon.ts" "\$@"
EOF
  chmod 755 "${BIN_DIR}/openscribe.tmp.$$"
  mv -f "${BIN_DIR}/openscribe.tmp.$$" "${BIN_DIR}/openscribe"

  finalize_install "${is_update}" "${was_running}"
}

if [[ "${FROM_SOURCE}" -eq 1 ]]; then install_from_source; else install_from_release; fi
