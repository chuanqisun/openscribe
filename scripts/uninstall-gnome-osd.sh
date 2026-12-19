#!/usr/bin/env bash
set -euo pipefail

UUID="openscribe-osd@openscribe.dev"
DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
TARGET="${DATA_HOME}/gnome-shell/extensions/${UUID}"

gnome-extensions disable "${UUID}" 2>/dev/null || true
if [[ -L "${TARGET}" || -d "${TARGET}" ]]; then
  rm -rf "${TARGET}"
  echo "Removed ${TARGET}"
else
  echo "Extension ${UUID} is not installed."
fi
