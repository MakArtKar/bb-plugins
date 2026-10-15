See and use an iOS Simulator device without leaving bb.

## What you get

- An **iOS Simulator** tab in the thread right panel (new tab → Actions).
- A live view of the device screen.
- Click to tap, drag to swipe, and type on the keyboard while the screen has
  focus. Buttons for Home, Lock, Boot, and Shut down.
- A device picker. The tab follows the device that an agent boots.

## How it works

The plugin lists devices with `xcrun simctl` and boots them headless, so no
Simulator.app window is necessary. The screen and the input go through
[AXe](https://github.com/cameroncooke/AXe). Everything runs on the machine of
the bb server.

## Requirements

- macOS with Xcode and an iOS simulator runtime.
- AXe: `brew install cameroncooke/axe/axe`.
