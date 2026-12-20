# Аккаунты (bb-plugin-web-accounts)

Chrome on the bb server that stays signed in to your accounts, for you and your agents.

- **Аккаунты page** in bb's sidebar: add a Google account, sign in on the live screen of the server's
  browser, star the default profile, close or delete profiles.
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

Several agents can work in one profile at once. One Playwright session launches Chrome and only
keeps it open; each agent (bb thread, or `WEB_ACCOUNTS_AGENT`) attaches its own session over a
socket in Playwright's `0700` directory and works in its own tab. Chrome closes when the last
agent closes its tab, after two idle hours, or when the user closes it on the page.

Data lives in `~/.local/share/web-accounts`: profiles, `accounts.json` (profiles, sites, default),
`secrets.env` for site passwords (written by `bb secret request`), and the Playwright CLI runtime.

## Requirements

Google Chrome, `tigervnc-standalone-server`, `tigervnc-tools`, `openbox`, `xauth`, `fonts-inter`, and
the pinned Playwright CLI:

```sh
mkdir -p ~/.local/share/web-accounts/runtime && cd ~/.local/share/web-accounts/runtime
npm init -y && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --save-exact @playwright/cli@0.1.27
```

The page assumes Chrome renders at twice the pixels: keep `SCALE` in `bin/web-accounts.mjs` and
`app.tsx` equal.
