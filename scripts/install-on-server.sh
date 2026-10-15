#!/usr/bin/env bash
# Builds and installs one plugin on the bb server (Hetzner, user bb).
#
# Run it from the Mac after `git push hetzner <ref>`:
#   ssh hetzner-bb 'bash -s --' < scripts/install-on-server.sh <ref> <plugin>
#   ssh hetzner-bb 'bash -s --' < scripts/install-on-server.sh --remove <ref>
#
# <ref> "main" uses the server checkout ~/bb-plugins (the push updates its
# working tree). Any other branch gets a detached worktree in
# ~/bb-plugins-review/<ref>, so a change can be reviewed without touching main.
# <plugin> is the directory suffix: file-tree for bb-plugin-file-tree.
# --remove <ref> deletes the review worktree and the pushed branch <ref> after a
# merge or reject.
set -euo pipefail

REPO="$HOME/bb-plugins"
REVIEW="$HOME/bb-plugins-review"
# The bb CLI of the server installation, and the system npm for `bb plugin build`.
for bin in "$HOME"/.bb-machines/*/npm/bin; do PATH="$bin:$PATH"; done
export PATH NODE_PATH=/usr/lib/node_modules

if [ "${1:-}" = "--remove" ]; then
  ref="${2:?usage: --remove <ref>}"
  dir="$REVIEW/${ref//\//_}"
  [ -d "$dir" ] && git -C "$REPO" worktree remove --force "$dir"
  git -C "$REPO" worktree prune
  git -C "$REPO" branch -q -D "$ref" 2>/dev/null || true
  echo "removed $dir and branch $ref"
  exit 0
fi

ref="${1:?usage: <ref> <plugin>}"
plugin="${2:?usage: <ref> <plugin>}"

if [ "$ref" = "main" ]; then
  dir="$REPO"
  [ "$(git -C "$REPO" rev-parse --abbrev-ref HEAD)" = "main" ] || { echo "$REPO is not on main" >&2; exit 1; }
else
  dir="$REVIEW/${ref//\//_}"
  git -C "$REPO" rev-parse --verify -q "refs/heads/$ref" >/dev/null || { echo "branch $ref is not pushed: git push hetzner HEAD:$ref" >&2; exit 1; }
  if [ -d "$dir" ]; then
    git -C "$dir" checkout -q --detach -f "refs/heads/$ref"
  else
    mkdir -p "$REVIEW"
    git -C "$REPO" worktree add -q --detach "$dir" "refs/heads/$ref"
  fi
fi

cd "$dir/bb-plugin-$plugin"
echo "== $plugin from $ref ($(git rev-parse --short HEAD)) in $PWD"
npm install --no-audit --no-fund --loglevel=error
# npm may rewrite the lock file; a changed tracked file blocks the next push.
git checkout -q -- package-lock.json 2>/dev/null || true
bb plugin build . >/dev/null
bb plugin install "$PWD" --yes | tail -n 2
bb plugin source "$plugin" | grep resolved
