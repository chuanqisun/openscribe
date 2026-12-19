#!/usr/bin/env bash
set -euo pipefail

UUID="openscribe-osd@openscribe.dev"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$(cd "${SCRIPT_DIR}/../shell/gnome-osd" && pwd)"
DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
EXT_DIR="${DATA_HOME}/gnome-shell/extensions"
TARGET="${EXT_DIR}/${UUID}"

mkdir -p "${EXT_DIR}"
ln -sfn "${SRC_DIR}" "${TARGET}"
echo "Linked ${TARGET} -> ${SRC_DIR}"

if gnome-extensions info "${UUID}" >/dev/null 2>&1; then
  gnome-extensions enable "${UUID}"
  echo "Enabled GNOME Shell extension: ${UUID}"
else
  # Pre-enable in gsettings so it activates automatically on next GNOME login.
  CUR="$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null || echo '@as []')"
  if [[ "${CUR}" != *"${UUID}"* ]]; then
    if [[ "${CUR}" == "@as []" || "${CUR}" == "[]" ]]; then
      NEXT="['${UUID}']"
    else
      NEXT="${CUR%]}, '${UUID}']"
    fi
    gsettings set org.gnome.shell enabled-extensions "${NEXT}" 2>/dev/null || true
  fi
  echo "Installed & pre-enabled ${UUID} (activates automatically on next GNOME login)."
fi
