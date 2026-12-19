#!/usr/bin/env bash
set -euo pipefail

RULE_PATH="/etc/udev/rules.d/70-openscribe.rules"
LEGACY_RULE_PATH="/etc/udev/rules.d/99-openscribe.rules"
RUN=()
if [[ "${EUID}" -ne 0 ]]; then
  RUN=(sudo)
fi

REMOVED=0
for f in "${RULE_PATH}" "${LEGACY_RULE_PATH}"; do
  if [[ -f "${f}" ]]; then
    "${RUN[@]}" rm -f "${f}"
    REMOVED=1
  fi
done

if [[ "${REMOVED}" -eq 1 ]]; then
  "${RUN[@]}" udevadm control --reload-rules
  "${RUN[@]}" udevadm trigger --action=change --subsystem-match=misc --sysname-match=uinput
  "${RUN[@]}" udevadm trigger --action=change --subsystem-match=input --sysname-match='event*'
  "${RUN[@]}" udevadm settle
  echo "Removed OpenScribe udev rules and restored default kernel ACLs."
else
  echo "OpenScribe udev rule is not installed."
fi
