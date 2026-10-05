#!/usr/bin/env bash
# Apply upstream changes of bb's plugins/thread-list between two bb releases.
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
git -C "$tmp" diff --binary "$from" "$to" -- plugins/thread-list >"$tmp/thread-list.diff"

if [ ! -s "$tmp/thread-list.diff" ]; then
  echo "No changes in plugins/thread-list between $from and $to."
  exit 0
fi

apply=(git -C "$repo_root" apply -p3 --directory="$plugin_path")
"${apply[@]}" --stat "$tmp/thread-list.diff"
if [ "$mode" = "--dry-run" ]; then
  "${apply[@]}" --check "$tmp/thread-list.diff" && echo "Applies cleanly."
  exit 0
fi

if "${apply[@]}" --reject "$tmp/thread-list.diff"; then
  echo "Applied cleanly."
else
  echo "Some hunks did not apply; resolve the *.rej files under $plugin_path." >&2
  echo "skills/thread-list is skills/thread-groups in this copy." >&2
fi
echo "Next: update the tag in README.md, then npm install, npx vitest run, bb plugin build ."
