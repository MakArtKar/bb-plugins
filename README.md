# bb-plugins

My plugins for [bb](https://getbb.app). Each directory is one plugin.

| Plugin | What it does |
|---|---|
| [bb-plugin-boards](bb-plugin-boards) | Infinite Excalidraw boards with live chats, web pages, saved GenUI and your own card types, editable by you and your agents. |
| [bb-plugin-web-accounts](bb-plugin-web-accounts) | Signed-in Chrome profiles on the server, one per Google account: sign in from a bb page, pick the default account, and agents browse with it instead of bb's built-in browsers. |

## Install

```sh
cd bb-plugin-<name>
npm ci
bb plugin build .
bb plugin install "$PWD" --yes
```

`node_modules/` and `dist/` are not committed.
