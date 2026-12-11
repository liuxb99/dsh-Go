#!/usr/bin/env bash
# Run the dsh-go plugin checker (manifest + --load of the host half).
# Usage: scripts/check.sh [extra checker flags]
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
kit="${DSH_HOME:-$HOME/.dsh}/skills/dsh-go-plugin/kit/bin/check.mjs"

if [[ ! -f "$kit" ]]; then
  echo "check: dsh-go plugin kit not found at $kit (set DSH_HOME)" >&2
  exit 1
fi

exec node "$kit" "$root" --load "$@"
