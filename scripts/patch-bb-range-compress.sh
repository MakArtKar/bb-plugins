#!/usr/bin/env bash
# Stops the bb server from gzip-compressing 206 Partial Content responses.
#
# Problem: bb's file preview always asks for a file with `Range: bytes=0-65535`.
# The server answers 206 and compresses the body with Hono's compress
# middleware, which does not skip range responses. Through remote access
# (https://<handle>.getbb.app, Cloudflare) such a response fails in the browser
# with "Failed to fetch". The same file without Range, or a file under 1 KB
# (not compressed), opens. Checked 2026-11-22 on bb 0.46.1.
#
# The patch adds one condition to the compress middleware in the running bb
# version: skip responses with status 206 or a Content-Range header.
# A bb update installs a new version without the patch; run `check` after it.
#
# Usage: patch-bb-range-compress.sh check|apply|restore|restart [--data-dir <dir>]
#   restart: stops the bb server process; bb-app starts it again in about a
#            second. The host daemon and running agents keep running.
set -euo pipefail

cmd="${1:?usage: check|apply|restore|restart [--data-dir <dir>]}"
data_dir="$(ls -d "$HOME"/.bb-machines/*/ 2>/dev/null | head -n 1)"
if [ "${2:-}" = "--data-dir" ]; then data_dir="${3:?--data-dir needs a directory}"; fi
data_dir="${data_dir%/}"

entry="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["entryPath"])' "$data_dir/bb-app-runtime.json")"
package_root="$(dirname "$(dirname "$entry")")"
target="$package_root/server/dist/start-server.js"
backup="$target.orig-range-compress"
server_url="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["serverUrl"])' "$data_dir/bb-app-runtime.json")"
version="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$package_root/package.json")"

anchor='    ctx.req.method === "HEAD" || // HEAD request'
patch_line='    ctx.res.status === 206 || ctx.res.headers.has("Content-Range") || // bb-plugins patch: no compression for range responses'

state() {
  if grep -qF "$patch_line" "$target"; then echo patched
  elif [ "$(grep -cF "$anchor" "$target")" = "1" ]; then echo unpatched
  else echo unknown
  fi
}

server_pid() {
  pgrep -f "^$(command -v node) $package_root/server/dist/index.js\$" || pgrep -f "$package_root/server/dist/index.js" || true
}

case "$cmd" in
  check)
    echo "bb $version: $(state) ($target)"
    ;;
  apply)
    case "$(state)" in
      patched) echo "bb $version: already patched" ;;
      unpatched)
        cp -p "$target" "$backup"
        python3 -I - "$target" "$anchor" "$patch_line" <<'EOF'
import sys
path, anchor, line = sys.argv[1:4]
text = open(path, encoding="utf-8").read()
assert text.count(anchor + "\n") == 1, "anchor not unique"
text = text.replace(anchor + "\n", anchor + "\n" + line + "\n", 1)
open(path, "w", encoding="utf-8").write(text)
EOF
        node --check "$target"
        echo "bb $version: patched; backup $backup. Run 'restart' to load it."
        ;;
      *) echo "bb $version: compress middleware not found; the patch does not fit this version" >&2; exit 1 ;;
    esac
    ;;
  restore)
    if [ -f "$backup" ]; then cp -p "$backup" "$target" && rm "$backup" && echo "bb $version: restored. Run 'restart' to load it."
    else echo "bb $version: no backup, nothing to restore"; fi
    ;;
  restart)
    pid="$(server_pid | head -n 1)"
    [ -n "$pid" ] || { echo "bb server process not found" >&2; exit 1; }
    kill -TERM "$pid"
    for _ in $(seq 1 30); do
      sleep 1
      new="$(server_pid | head -n 1)"
      if [ -n "$new" ] && [ "$new" != "$pid" ] && curl -fsS -o /dev/null "$server_url/health"; then
        echo "bb server restarted: pid $pid -> $new"; exit 0
      fi
    done
    echo "bb server did not come back in 30 s; check $data_dir/logs/" >&2; exit 1
    ;;
  *) echo "unknown command: $cmd" >&2; exit 2 ;;
esac
