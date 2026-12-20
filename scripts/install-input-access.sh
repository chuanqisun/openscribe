#!/usr/bin/env bash
set -euo pipefail

# Grants the active local desktop user (via systemd-logind uaccess ACLs)
# access to /dev/uinput and keyboard evdev nodes (including KMonad output).
#
# CRITICAL: Numbered 70- so it runs AFTER 60-input-id.rules (sets ID_INPUT_KEYBOARD=1)
# and BEFORE 73-seat-late.rules (executes RUN{builtin}+="uaccess").
# Works instantaneously in the current session with ZERO relogin and NO systemd service.

RULE_PATH="/etc/udev/rules.d/70-openscribe.rules"
LEGACY_RULE_PATH="/etc/udev/rules.d/99-openscribe.rules"
RUN=()
if [[ "${EUID}" -ne 0 ]]; then
  RUN=(sudo)
fi

if [[ -f "${LEGACY_RULE_PATH}" ]]; then
  "${RUN[@]}" rm -f "${LEGACY_RULE_PATH}"
fi

"${RUN[@]}" tee "${RULE_PATH}" >/dev/null <<'EOF'
# OpenScribe: dynamic local-seat ACLs (runs before 73-seat-late.rules; no systemd service)
KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess"
SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_KEYBOARD}=="1", TAG+="uaccess"
EOF

[[ -e /dev/uinput ]] || "${RUN[@]}" modprobe uinput 2>/dev/null || true

"${RUN[@]}" udevadm control --reload-rules
"${RUN[@]}" udevadm trigger --action=change --subsystem-match=misc --sysname-match=uinput
"${RUN[@]}" udevadm trigger --action=change --subsystem-match=input --sysname-match='event*'
"${RUN[@]}" udevadm settle

echo "Installed ${RULE_PATH} and triggered uaccess ACL refresh."
