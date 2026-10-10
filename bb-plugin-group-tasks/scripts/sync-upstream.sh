#!/usr/bin/env bash
# Apply upstream changes of bb's plugins/tasks between two bb releases.
# Usage: scripts/sync-upstream.sh <from-tag> <to-tag> [--dry-run]
# Example: scripts/sync-upstream.sh desktop-v0.45.0 desktop-v0.46.0
set -euo pipefail

from=${1:?usage: sync-upstream.sh <from-tag> <to-tag> [--dry-run]}
to=${2:?usage: sync-upstream.sh <from-tag> <to-tag> [--dry-run]}
mode=${3:-}

plugin_dir=$(cd "$(dirname "$0")/.." && pwd)
repo_root=$(git -C "$plugin_dir" rev-parse --show-toplevel)
plugin_path=${plugin_dir#"$repo_root"/}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git -C "$tmp" init -q
git -C "$tmp" remote add upstream https://github.com/get-bb/bb.git
git -C "$tmp" fetch -q --depth=1 --filter=blob:none upstream \
  "refs/tags/$from:refs/tags/$from" "refs/tags/$to:refs/tags/$to"
git -C "$tmp" diff --binary "$from" "$to" -- plugins/tasks >"$tmp/tasks.diff"

if [ ! -s "$tmp/tasks.diff" ]; then
  echo "No changes in plugins/tasks between $from and $to."
  exit 0
fi

apply=(git -C "$repo_root" apply -p3 --directory="$plugin_path")
"${apply[@]}" --stat "$tmp/tasks.diff"
if [ "$mode" = "--dry-run" ]; then
  "${apply[@]}" --check "$tmp/tasks.diff" && echo "Applies cleanly."
  exit 0
fi

if "${apply[@]}" --reject "$tmp/tasks.diff"; then
  echo "Applied cleanly."
else
  echo "Some hunks did not apply; resolve the *.rej files under $plugin_path." >&2
fi
echo "README.md, package.json, and tsconfig.json hunks are expected to fail." >&2
echo "Next: update the tag in README.md, then npm install --legacy-peer-deps, npx vitest run, bb plugin build ."
