#!/usr/bin/env bash
# runtimes/dvcr-go/build-all.sh — Cross-compile zero-dependency static dvcr-go binaries
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
OUT_DIR="${1:-${ROOT_DIR}/dist}"
GO_BIN="$(command -v go || echo /opt/homebrew/bin/go)"

mkdir -p "${OUT_DIR}"

TARGETS=(
  "darwin arm64 dvcr-go-darwin-arm64"
  "linux amd64 dvcr-go-linux-amd64"
  "windows amd64 dvcr-go-windows-amd64.exe"
)

for entry in "${TARGETS[@]}"; do
  read -r goos goarch outname <<< "${entry}"
  echo "Building ${outname} (${goos}/${goarch}, CGO_ENABLED=0)..."
  (
    cd "${SCRIPT_DIR}"
    CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
      "${GO_BIN}" build -trimpath -ldflags="-s -w" -o "${OUT_DIR}/${outname}" .
  )
done

CHECKSUM_FILE="${OUT_DIR}/dvcr-go-checksums.sha256"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "${OUT_DIR}" && sha256sum dvcr-go-darwin-arm64 dvcr-go-linux-amd64 dvcr-go-windows-amd64.exe > "${CHECKSUM_FILE}")
else
  (cd "${OUT_DIR}" && shasum -a 256 dvcr-go-darwin-arm64 dvcr-go-linux-amd64 dvcr-go-windows-amd64.exe > "${CHECKSUM_FILE}")
fi

echo ""
echo "dvcr-go static binaries ready:"
ls -lh "${OUT_DIR}"/dvcr-go-*
echo ""
cat "${CHECKSUM_FILE}"
