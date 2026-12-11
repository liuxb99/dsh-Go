#!/usr/bin/env bash
# Build the real DirectWork node used by the local-node E2E driver.
#
#   scripts/build-local-node.sh [OUT_BIN]
#
# Needs the DirectWork checkout (default /root/workspace/DirectWork) and Go.
# The binary is NOT installed as a service and the node E2E runs it in
# execution-only mode on a loopback port with a throwaway data directory.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-${DIRECTWORK_NODE_BIN:-/tmp/directwork-node}}"
REPO="${DIRECTWORK_REPO:-/root/workspace/DirectWork}"
[[ -d "$REPO/cmd/directwork-node" ]] || { echo "no DirectWork checkout at $REPO" >&2; exit 2; }
command -v go >/dev/null || { echo "go is required to build directwork-node" >&2; exit 2; }
(cd "$REPO" && go build -o "$OUT" ./cmd/directwork-node)
echo "directwork-node: $OUT"
