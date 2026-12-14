#!/usr/bin/env bash
# deploy/build-airgap-bundle.sh — RFC-0001 v0.4 Çevrimdışı (Air-Gap) Dağıtım Paketi Üreticisi
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${1:-${ROOT_DIR}/dist}"
PKG_VERSION="$(node -p "require('${ROOT_DIR}/package.json').version" 2>/dev/null || echo '0.5.0')"
BUNDLE_NAME="ahtml-stack-airgap-v${PKG_VERSION}.tar.gz"
BUNDLE_PATH="${OUT_DIR}/${BUNDLE_NAME}"
CHECKSUM_PATH="${BUNDLE_PATH}.sha256"

mkdir -p "${OUT_DIR}"

# Yalnızca sıfır bağımlılıklı çalışma zamanı dosyalarını paketle
(
  cd "${ROOT_DIR}"
  COPYFILE_DISABLE=1 tar -czf "${BUNDLE_PATH}" \
    package.json \
    LICENSE \
    .env.example \
    src \
    public \
    cprocs \
    docs/RFC-0001.txt \
    deploy
)

if command -v sha256sum >/dev/null 2>&1; then
  (cd "${OUT_DIR}" && sha256sum "${BUNDLE_NAME}" > "${CHECKSUM_PATH}")
elif command -v shasum >/dev/null 2>&1; then
  (cd "${OUT_DIR}" && shasum -a 256 "${BUNDLE_NAME}" > "${CHECKSUM_PATH}")
else
  echo "HATA: sha256sum veya shasum bulunamadı." >&2
  exit 1
fi

SIZE_BYTES="$(wc -c < "${BUNDLE_PATH}" | tr -d ' ')"
SIZE_KB="$(awk "BEGIN { printf \"%.1f\", ${SIZE_BYTES} / 1024 }")"

echo "Air-Gap paketi hazır:"
echo "  Arşiv   : ${BUNDLE_PATH} (${SIZE_KB} KB)"
echo "  SHA-256 : $(cat "${CHECKSUM_PATH}")"
