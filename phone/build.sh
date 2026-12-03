#!/usr/bin/env bash
# Builds tidysum-phone for every platform Tidysum installs on, into $1 (default dist/).
# Reproducible: the same Go (go.mod's toolchain) and sources give byte-identical files, so
# SHA256SUMS, committed here, pins exactly what CI publishes and what `tidysum phone` downloads.
set -euo pipefail
cd "$(dirname "$0")"
out="${1:-dist}"
version="$(cat VERSION)"
mkdir -p "$out"
for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
  os="${target%-*}"
  arch="${target#*-}"
  [[ "$arch" == x64 ]] && arch=amd64
  GOOS="$os" GOARCH="$arch" CGO_ENABLED=0 GOFLAGS=-mod=readonly go build -trimpath -buildvcs=false \
    -ldflags "-s -w -buildid= -X main.version=$version" -o "$out/tidysum-phone-$target" .
done
(cd "$out" && { sha256sum tidysum-phone-* 2>/dev/null || shasum -a 256 tidysum-phone-*; })
