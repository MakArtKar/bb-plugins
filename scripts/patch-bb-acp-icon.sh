#!/usr/bin/env bash
# Gives the custom ACP agent "antigravity" (Google Antigravity CLI, `agy acp`)
# the Google logo in bb instead of the generic "Toolbox" glyph.
#
# Problem: bb's built-in ACP providers plugin (provider-acp) gives every agent
# from its `customAgents` setting the same "Toolbox" glyph, and the setting has
# no icon field. Checked 2026-11-27 on bb 0.46.1.
#
# The patch changes the bundled plugin in the running bb version:
#   - adds icons/google.svg and declares it in package.json
#     (bb.branding.experimental_icons.google);
#   - in dist/server.js, uses the icon "provider-acp/google" for the custom
#     agent with id "antigravity"; other custom agents keep "Toolbox".
# A bb update installs a new version without the patch; run `check` after it.
#
# Usage: patch-bb-acp-icon.sh check|apply|restore|restart [--data-dir <dir>]
#   restart: stops the bb server process; bb-app starts it again in about a
#            second. The host daemon and running agents keep running.
set -euo pipefail

cmd="${1:?usage: check|apply|restore|restart [--data-dir <dir>]}"
data_dir="$(ls -d "$HOME"/.bb-machines/*/ 2>/dev/null | head -n 1)"
if [ "${2:-}" = "--data-dir" ]; then data_dir="${3:?--data-dir needs a directory}"; fi
data_dir="${data_dir%/}"

entry="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["entryPath"])' "$data_dir/bb-app-runtime.json")"
package_root="$(dirname "$(dirname "$entry")")"
plugin_dir="$package_root/server/dist/builtin-plugins/provider-acp"
server_js="$plugin_dir/dist/server.js"
manifest="$plugin_dir/package.json"
icon="$plugin_dir/icons/google.svg"
suffix=".orig-acp-icon"
server_url="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["serverUrl"])' "$data_dir/bb-app-runtime.json")"
version="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$package_root/package.json")"

marker='"provider-acp/google"'
# Minified: icon:<defaultGlyph>,launch:{displayName:<agent>.displayName
anchor_re='icon:(\w+),launch:\{displayName:(\w+)\.displayName'

state() {
  if grep -qF "$marker" "$server_js"; then echo patched
  elif [ "$(grep -oE "$anchor_re" "$server_js" | wc -l)" = "1" ]; then echo unpatched
  else echo unknown
  fi
}

server_pid() {
  pgrep -f "^$(command -v node) $package_root/server/dist/index.js\$" || pgrep -f "$package_root/server/dist/index.js" || true
}

write_icon() {
  cat > "$icon" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
  <title>Google</title>
  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
</svg>
SVG
}

case "$cmd" in
  check)
    echo "bb $version: $(state) ($server_js)"
    ;;
  apply)
    case "$(state)" in
      patched) echo "bb $version: already patched" ;;
      unpatched)
        cp -p "$server_js" "$server_js$suffix"
        cp -p "$manifest" "$manifest$suffix"
        write_icon
        python3 -I - "$server_js" "$manifest" "$anchor_re" <<'EOF'
import json, re, sys
server_js, manifest, anchor_re = sys.argv[1:4]
text = open(server_js, encoding="utf-8").read()
matches = re.findall(anchor_re, text)
assert len(matches) == 1, f"anchor matched {len(matches)} times"
text = re.sub(
    anchor_re,
    lambda m: f'icon:{m[2]}.id==="antigravity"?"provider-acp/google":{m[1]},launch:{{displayName:{m[2]}.displayName',
    text,
    count=1,
)
open(server_js, "w", encoding="utf-8").write(text)
data = json.load(open(manifest, encoding="utf-8"))
data["bb"]["branding"]["experimental_icons"]["google"] = "./icons/google.svg"
open(manifest, "w", encoding="utf-8").write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
EOF
        node --check "$server_js"
        echo "bb $version: patched; backups *$suffix. Run 'restart' to load it."
        ;;
      *) echo "bb $version: custom agent icon not found; the patch does not fit this version" >&2; exit 1 ;;
    esac
    ;;
  restore)
    if [ -f "$server_js$suffix" ]; then
      cp -p "$server_js$suffix" "$server_js" && rm "$server_js$suffix"
      [ -f "$manifest$suffix" ] && cp -p "$manifest$suffix" "$manifest" && rm "$manifest$suffix"
      rm -f "$icon"
      echo "bb $version: restored. Run 'restart' to load it."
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
