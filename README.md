# bb-plugins

My plugins for [bb](https://getbb.app). Each directory is one plugin.

| Plugin | What it does |
|---|---|
| [bb-plugin-boards](bb-plugin-boards) | Infinite Excalidraw boards with live chats, web pages, saved GenUI and your own card types, editable by you and your agents. |
| [bb-plugin-multiplayer](bb-plugin-multiplayer) | Your teammates' threads in your bb, live, and you write in them with your own agent. Teams with invite codes; the hub runs in your bb, on one of its machines or on a server. |
| [bb-plugin-web-accounts](bb-plugin-web-accounts) | Signed-in Chrome profiles on the server, one per Google account: sign in from a bb page, pick the default account, and agents browse with it instead of bb's built-in browsers. |

## Install

From GitHub, one plugin at a time:

```sh
bb plugin install git:https://github.com/MakArtKar/bb-plugins.git@main --subdirectory bb-plugin-<name>
```

From a clone:

```sh
cd bb-plugin-<name>
npm ci
bb plugin build .
bb plugin install "$PWD" --yes
```

`node_modules/` and `dist/` are not committed.
