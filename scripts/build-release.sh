#!/usr/bin/env bash
set -euo pipefail

# Builds a self-contained single executable (`dist/openscribe`) with native
# `openscribe-inputd`, GJS shells, icons, and setup scripts embedded inside.
# Pass `--tarball` to also create `dist/openscribe-linux-<arch>.tar.gz`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

MAKE_TARBALL=0
for arg in "$@"; do
  case "${arg}" in
    --tarball) MAKE_TARBALL=1 ;;
    -h|--help)
      echo "Usage: scripts/build-release.sh [--tarball]"
      exit 0
      ;;
    *)
      echo "Unknown option: ${arg}" >&2
      exit 1
      ;;
  esac
done

case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "Unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

resolve_git_version() {
  local raw
  raw="$(git describe --tags --long --always 2>/dev/null || true)"
  if [[ -z "${raw}" ]]; then
    echo "dev"
  elif [[ "${raw}" =~ ^(.+)-([0-9]+)-g([0-9a-f]+)$ ]]; then
    if [[ "${BASH_REMATCH[2]}" == "0" ]]; then
      echo "${BASH_REMATCH[1]} (${BASH_REMATCH[3]})"
    else
      echo "${BASH_REMATCH[1]}+${BASH_REMATCH[2]} (${BASH_REMATCH[3]})"
    fi
  else
    echo "${raw}"
  fi
}

VERSION="${OPENSCRIBE_VERSION:-$(resolve_git_version)}"

mkdir -p dist

echo "[build] Compiling native openscribe-inputd (${ARCH})..."
gcc -O2 -Wall -Wextra -o dist/openscribe-inputd native/inputd/openscribe-inputd.c

echo "[build] Compiling single executable dist/openscribe (${VERSION}, linux-${ARCH})..."
bun build --compile --minify \
  --define "__OPENSCRIBE_VERSION__=\"${VERSION}\"" \
  src/release-entry.ts \
  --outfile dist/openscribe

chmod 755 dist/openscribe

echo "[build] Smoke-testing single executable..."
GOT_VERSION="$(./dist/openscribe --version)"
if [[ "${GOT_VERSION}" != "${VERSION}" ]]; then
  echo "Error: expected version '${VERSION}', got '${GOT_VERSION}'" >&2
  exit 1
fi
./dist/openscribe ctl --help >/dev/null
echo "[build] Built dist/openscribe (${GOT_VERSION}, $(du -h dist/openscribe | cut -f1))"

if [[ "${MAKE_TARBALL}" -eq 1 ]]; then
  TARBALL="dist/openscribe-linux-${ARCH}.tar.gz"
  tar -C dist -czf "${TARBALL}" openscribe
  echo "[build] Packaged ${TARBALL} ($(du -h "${TARBALL}" | cut -f1))"
fi
