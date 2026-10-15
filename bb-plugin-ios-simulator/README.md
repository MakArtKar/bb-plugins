# bb-plugin-ios-simulator

Shows an iOS Simulator device in the bb thread right panel
(new tab → Actions → **iOS Simulator**).

- `host.ts` — runs on each bb machine. On a Mac with Xcode it lists iOS
  devices, boots or shuts them down with `xcrun simctl`, and sends taps,
  swipes, buttons, and keys through `axe`. `streamVideo` runs
  `axe stream-video` and sends each JPEG frame to the server as a `frame`
  host signal. Other machines answer "unavailable".
- `server.ts` — picks the machine (the panel's pick, else the machine of the
  thread, else the first Mac with Xcode) and forwards the panel's calls to
  it. Serves the screen as an MJPEG stream at
  `/api/v1/plugins/ios-simulator/http/stream?host=…&udid=…`, built from the
  host's `frame` signals.
- `contract.ts` — the host contract and the shared types.
- `app.tsx` — the panel: device picker, Boot / Shut down, keyboard language,
  Home, Lock, and the live screen. Click to tap, drag to swipe, type after a
  click on the screen, paste to type the clipboard text.
- `skills/ios-simulator/SKILL.md` — tells agents to boot devices headless so
  that the user sees them in the panel.

## Requirements

- A bb machine with macOS, Xcode, and an iOS simulator runtime.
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
- The bb server can run on another machine (for example Linux). Then each
  frame goes Mac → bb server → viewer: about 100 KB per frame at 15 fps, and
  the latency of both hops.

## Build and install

```sh
npm install
bb plugin build .
bb plugin install "$PWD" --yes
```
