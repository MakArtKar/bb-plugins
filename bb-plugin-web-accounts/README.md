# Аккаунты (bb-plugin-web-accounts)

Chrome on the bb server that stays signed in to your accounts, for you and your agents.

- **Аккаунты page** in bb's sidebar: add a Google account, sign in on the live screen of the server's
  browser, star the default profile, close or delete profiles.
- **«Браузер» tab in a thread's side panel**: opens by itself when the thread's agent opens a
  browser, shows live only the tabs that agent opened, and takes your clicks, typing, copy and
  paste. It stays after the agent finishes, until its tabs are closed.
- **`web-accounts` command** (`bin/web-accounts.mjs`, linked to `~/.local/bin` when the plugin loads):
  one Chrome profile per Google account, a list of which sites belong to which profile, and
  [Playwright CLI](https://github.com/microsoft/playwright-cli) commands for agents.
- **Agent rules**: every thread is told to use these profiles instead of other browsers, and to
  stay in the default profile unless asked for another account. The `browser` skill explains how.

## How it works

Chrome runs on a TigerVNC screen (`Xtigervnc`, Openbox) on the server. The screen listens only on
a `0600` Unix socket; the plugin relays it over a WebSocket that admits only devices signed in to
this bb, and the page shows it with noVNC. Agents drive the same Chrome through a pipe, never a
debugging port.

A restart of bb kills the screen and every Chrome, and their sockets stay in `/tmp`. The next `open`
starts them again: a socket counts only while a process listens on it. The screen takes the first free
display from `:57`; every command then uses the display of the running screen.

Several agents can work in one profile at once. One Playwright session launches Chrome and only
keeps it open; each agent (bb thread, or `WEB_ACCOUNTS_AGENT`) attaches its own session over a
socket in Playwright's `0700` directory and works in its own Chrome window, recorded in
`agents/<profile>--<agent>.json`. Popups and tabs opened from an agent's tabs are its own too.
Chrome closes when the last agent closes its tabs, after 12 idle hours, or when the user closes it
on the page. A window left open and unused for 12 hours is closed at the next `open`.

The side panel tab gets its picture from `web-accounts stream <thread>` (`bin/stream.mjs`), which
casts the shown tab as JPEG frames, also when its window is behind others. It runs only while the
tab is visible. A slow connection gets fewer frames, never older ones. Chrome draws drop-down lists outside the page, so the tab shows their options
itself. Its other menus, such as the right-click one, do not appear there; the enlarge button
opens the window on the Аккаунты page.

Data lives in `~/.local/share/web-accounts`: profiles, `accounts.json` (profiles, sites, default),
`secrets.env` for site passwords (written by `bb secret request`), and the Playwright CLI runtime.

## Requirements

Google Chrome, `tigervnc-standalone-server`, `tigervnc-tools`, `openbox`, `xauth`, `x11-xserver-utils`, `fonts-inter`, and
the pinned Playwright CLI:

```sh
mkdir -p ~/.local/share/web-accounts/runtime && cd ~/.local/share/web-accounts/runtime
npm init -y && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --save-exact @playwright/cli@0.1.27
```

The page assumes Chrome renders at twice the pixels: keep `SCALE` in `bin/web-accounts.mjs` and
`app.tsx` equal, and `MIN_SCREEN` too: the screen follows the size of the Аккаунты page but never gets
smaller than that, because sites cut their content off in a narrow window.
