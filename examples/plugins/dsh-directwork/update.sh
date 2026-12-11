#!/usr/bin/env bash
# Update an installed dsh-directwork in place (same profile link, new code).
#
#   ./update.sh [--profile NAME] [--skip-check]
#
# After updating, restart the engine from the app's Plugins / Engine page: the
# manifest is re-read automatically, lib/ code is not hot-reloaded.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${DSH_PROFILE:-web}"
CHECK=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --skip-check) CHECK=0; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
command -v dsh >/dev/null || { echo "dsh CLI not found" >&2; exit 2; }
if [[ "$CHECK" == 1 ]]; then
  CHECKER="$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs"
  [[ -f "$CHECKER" ]] || { echo "dsh-go plugin checker not found: $CHECKER" >&2; exit 2; }
  node "$CHECKER" "$HERE" --load
fi
# pnpm re-resolves the existing directory link; --save-exact keeps it a link.
dsh plugin --profile "$PROFILE" add "$HERE"
echo "updated dsh-directwork in profile '$PROFILE'"
echo "restart the engine in the app (Plugins -> dsh-directwork -> restart kernel) to load lib/ changes"
