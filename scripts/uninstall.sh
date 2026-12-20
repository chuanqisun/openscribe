#!/usr/bin/env bash
set -euo pipefail

# OpenScribe uninstaller (works for both single-binary and --from-source installs).
# Pass --purge to also remove user configuration in ~/.config/openscribe.

DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME}/.config}"
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}"
APP_DIR="${OPENSCRIBE_DIR:-${DATA_HOME}/openscribe}"
BIN_DIR="${HOME}/.local/bin"
APPS_DIR="${DATA_HOME}/applications"
ICONS_DIR="${DATA_HOME}/icons/hicolor/scalable/apps"
AUTOSTART_DIR="${CONFIG_HOME}/autostart"
GNOME_EXT_UUID="openscribe-osd@openscribe.dev"
GNOME_EXT_TARGET="${DATA_HOME}/gnome-shell/extensions/${GNOME_EXT_UUID}"

PURGE=0
for arg in "$@"; do
  case "${arg}" in
    --purge) PURGE=1 ;;
    -h|--help) echo "Usage: uninstall.sh [--purge]"; exit 0 ;;
    *) echo "Unknown option: ${arg}" >&2; exit 1 ;;
  esac
done

echo "Stopping running OpenScribe processes (if any)..."
[[ -x "${BIN_DIR}/openscribe-ctl" ]] && "${BIN_DIR}/openscribe-ctl" quit >/dev/null 2>&1 || true
pkill -f "${APP_DIR}/src/daemon.ts" >/dev/null 2>&1 || true
pkill -f "${APP_DIR}/(runtime/)?dist/openscribe-inputd" >/dev/null 2>&1 || true
if [[ -e "${BIN_DIR}/openscribe" ]]; then
  BIN_REAL="$(readlink -f "${BIN_DIR}/openscribe" 2>/dev/null || true)"
  for p in /proc/[0-9]*/exe; do
    if [[ "$(readlink -f "${p}" 2>/dev/null || true)" == "${BIN_REAL}" ]]; then
      PID="${p#/proc/}"; kill "${PID%/exe}" >/dev/null 2>&1 || true
    fi
  done
fi

if command -v gnome-extensions >/dev/null 2>&1; then
  gnome-extensions disable "${GNOME_EXT_UUID}" >/dev/null 2>&1 || true
fi
if command -v gsettings >/dev/null 2>&1; then
  UUID_RE="${GNOME_EXT_UUID//./\\.}"
  for gkey in enabled-extensions disabled-extensions; do
    CUR_EXT="$(gsettings get org.gnome.shell "${gkey}" 2>/dev/null || true)"
    if [[ "${CUR_EXT}" == *"${GNOME_EXT_UUID}"* ]]; then
      NEXT_EXT="$(printf '%s' "${CUR_EXT}" | sed -E "s/, *'${UUID_RE}'//g; s/'${UUID_RE}', *//g; s/'${UUID_RE}'//g")"
      [[ "${NEXT_EXT}" == "[]" ]] && NEXT_EXT="@as []"
      gsettings set org.gnome.shell "${gkey}" "${NEXT_EXT}" >/dev/null 2>&1 || true
    fi
  done
fi
if [[ -L "${GNOME_EXT_TARGET}" || -d "${GNOME_EXT_TARGET}" ]]; then
  rm -rf "${GNOME_EXT_TARGET}"
  echo "Removed GNOME OSD extension (${GNOME_EXT_TARGET})."
fi

if [[ -f /etc/udev/rules.d/70-openscribe.rules || -f /etc/udev/rules.d/99-openscribe.rules ]]; then
  echo "Removing OpenScribe udev rule (requires authorization)..."
  UNINSTALL_UDEV=""
  for cand in "${APP_DIR}/runtime/scripts/uninstall-input-access.sh" "${APP_DIR}/scripts/uninstall-input-access.sh"; do
    [[ -x "${cand}" ]] && { UNINSTALL_UDEV="${cand}"; break; }
  done
  if [[ -n "${UNINSTALL_UDEV}" ]]; then
    if [[ -t 0 ]] && command -v sudo >/dev/null 2>&1; then
      "${UNINSTALL_UDEV}" || echo "Warning: Could not remove udev rule automatically." >&2
    elif command -v pkexec >/dev/null 2>&1; then
      pkexec "${UNINSTALL_UDEV}" || echo "Warning: Could not remove udev rule automatically." >&2
    else
      echo "Note: Remove /etc/udev/rules.d/70-openscribe.rules manually with sudo." >&2
    fi
  else
    echo "Note: Remove /etc/udev/rules.d/70-openscribe.rules manually with sudo." >&2
  fi
fi

rm -f "${BIN_DIR}/openscribe" \
      "${BIN_DIR}/openscribe-ctl" \
      "${APPS_DIR}/openscribe.desktop" \
      "${ICONS_DIR}/openscribe.svg" \
      "${AUTOSTART_DIR}/openscribe.desktop" \
      "${RUNTIME_DIR}/openscribe.runtime.json" \
      "${RUNTIME_DIR}/openscribe.token" \
      "${RUNTIME_DIR}/openscribe-inputd.sock"

command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "${APPS_DIR}" >/dev/null 2>&1 || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -f -t "${DATA_HOME}/icons/hicolor" >/dev/null 2>&1 || true

[[ -d "${APP_DIR}" ]] && { rm -rf "${APP_DIR}"; echo "Removed ${APP_DIR}."; }

if [[ "${PURGE}" -eq 1 ]]; then
  rm -rf "${CONFIG_HOME}/openscribe"
  echo "Removed configuration in ${CONFIG_HOME}/openscribe."
  echo "Note: If you stored an API key in your OS keyring, remove 'dev.openscribe.app' in Passwords and Keys."
else
  echo "Kept user config in ${CONFIG_HOME}/openscribe (re-run with --purge to remove)."
fi

echo "OpenScribe uninstalled."
