#!/usr/bin/env bash
set -euo pipefail

# Builds a self-contained single executable (`dist/openscribe`) with native
# `openscribe-inputd`, GJS shells, icons, and setup scripts embedded inside.
# Pass `--tarball` to also package `dist/openscribe-linux-<arch>.tar.gz`.

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

MAKE_TARBALL=0
for arg in "$@"; do
  case "${arg}" in
    --tarball) MAKE_TARBALL=1 ;;
    -h|--help) echo "Usage: scripts/build-release.sh [--tarball]"; exit 0 ;;
    *) echo "Unknown option: ${arg}" >&2; exit 1 ;;
  esac
done

case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

# Single source of truth for version formatting lives in src/core/setup.ts (`daemon.ts --version`).
VERSION="${OPENSCRIBE_VERSION:-$(bun src/daemon.ts --version)}"
mkdir -p dist

echo "[build] Compiling native openscribe-inputd (${ARCH})..."
gcc -O2 -Wall -Wextra -o dist/openscribe-inputd native/inputd/openscribe-inputd.c

echo "[build] Compiling single executable dist/openscribe (${VERSION}, linux-${ARCH})..."
bun build --compile --minify \
  --define "__OPENSCRIBE_VERSION__=\"${VERSION}\"" \
  src/release-entry.ts \
  --outfile dist/openscribe
chmod 755 dist/openscribe

GOT_VERSION="$(./dist/openscribe --version)"
[[ "${GOT_VERSION}" == "${VERSION}" ]] || { echo "Error: expected '${VERSION}', got '${GOT_VERSION}'" >&2; exit 1; }
./dist/openscribe ctl --help >/dev/null
echo "[build] Built dist/openscribe (${GOT_VERSION}, $(du -h dist/openscribe | cut -f1))"

if [[ "${MAKE_TARBALL}" -eq 1 ]]; then
  TARBALL="dist/openscribe-linux-${ARCH}.tar.gz"
  tar -C dist -czf "${TARBALL}" openscribe
  echo "[build] Packaged ${TARBALL} ($(du -h "${TARBALL}" | cut -f1))"
fi
