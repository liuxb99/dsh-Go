#!/usr/bin/env bash
# Build the installable .tgz and print the GitHub Release install command.
# Usage: scripts/release.sh [--no-build]
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

name="$(node -p "require('./package.json').name")"
version="$(node -p "require('./package.json').version")"
repo="${GITHUB_REPOSITORY:-<org>/<repo>}"
tgz="dist/${name}-${version}.tgz"

if [[ "${1:-}" != "--no-build" ]]; then
  rm -rf dist
  mkdir -p dist
  npm pack --pack-destination dist >/dev/null
fi

if [[ ! -f "$tgz" ]]; then
  echo "release: expected $tgz (run without --no-build)" >&2
  exit 1
fi

echo "artifact: $tgz ($(stat -c %s "$tgz") bytes)"
echo
echo "install on the phone (profile web is the dsh-go host):"
echo "  dsh plugin --profile web add \\"
echo "    https://github.com/${repo}/releases/download/v${version}/${name}-${version}.tgz"
echo
echo "uninstall (remove first, then delete the source directory):"
echo "  dsh plugin --profile web remove ${name}"
