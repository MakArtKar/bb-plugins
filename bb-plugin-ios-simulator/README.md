# bb-plugin-ios-simulator

Shows an iOS Simulator device in the bb thread right panel
(new tab → Actions → **iOS Simulator**).

- `server.ts` — lists iOS devices and boots or shuts them down with
  `xcrun simctl`. Serves the screen as an MJPEG stream at
  `/api/v1/plugins/ios-simulator/http/stream?udid=…` (from
  `axe stream-video`). RPC methods send taps, swipes, buttons, and keys
  through `axe`.
- `app.tsx` — the panel: device picker, Boot / Shut down, keyboard language,
  Home, Lock, and the live screen. Click to tap, drag to swipe, type after a
  click on the screen, paste to type the clipboard text.
- `skills/ios-simulator/SKILL.md` — tells agents to boot devices headless so
  that the user sees them in the panel.

## Requirements

- macOS, Xcode, and an iOS simulator runtime.
- [AXe](https://github.com/cameroncooke/AXe): `brew install cameroncooke/axe/axe`.

## Limits

- Portrait only: tap coordinates use the screen size of the front app.
- One input command takes about 0.5–1 s, because each one starts `axe`.
- Typed letters go as key presses, like a hardware keyboard. The active iOS
  keyboard language decides the alphabet: with Russian active, "wifi" becomes
  "Цшаш". The globe button switches the language (Control-Space). Russian
  letters are sent as their ЙЦУКЕН keys.
- Pasted text and other Unicode (emoji) go through the simulator pasteboard
  and Command-V. This replaces the pasteboard contents of the device.
- The bb server must run on the Mac that runs the simulator.

## Build and install

```sh
npm install
bb plugin build .
bb plugin install "$PWD" --yes
```
