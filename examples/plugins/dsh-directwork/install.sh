#!/usr/bin/env bash
# Install dsh-directwork into a DSH profile (default: web, the dsh-go host).
#
#   ./install.sh [--profile NAME] [--skip-check]
#
# The package directory is linked into the profile: do not delete it.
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
dsh plugin --profile "$PROFILE" add "$HERE"
echo "installed dsh-directwork into profile '$PROFILE' (linked to $HERE)"
echo "the app's native surface appears after the engine reloads the plugin"
