---
name: ios-simulator
description: Run and show iOS apps in the iOS Simulator panel of the bb right sidebar instead of the external Simulator.app. Use whenever you boot a simulator, build, run, or test an iOS app or Shortcut in the simulator, or when the user asks to see the simulator.
---

# iOS Simulator panel

The user can see one iOS Simulator device inside bb: right panel → new tab →
Actions → **iOS Simulator**. The panel shows the screen live. The user can tap,
swipe, type, and press Home or Lock in it.

The panel shows the device that the user selected, if it is booted. Otherwise
it shows the first booted device. Thus, a device that you boot appears in the
panel automatically.

## Rules

- In bb, always use this panel, not the external Simulator.app.
- Boot the device headless with `xcrun simctl boot <udid>`, then wait with
  `xcrun simctl bootstatus <udid>`. Do not run `open -a Simulator`, and do not
  open Simulator.app in another way, unless the user asks for the external
  window. Other skills and docs that say `open -a Simulator` mean this panel
  in bb.
- Use one booted device at a time, if possible. Then the panel shows the
  device that you use.
- Install and start the app with `xcrun simctl install <udid> <App.app>` and
  `xcrun simctl launch <udid> <bundle-id>`.
- To drive the UI yourself, use `axe` (`axe tap`, `axe swipe`, `axe type`,
  `axe describe-ui`, `axe screenshot`). The user sees each action in the panel.
- After you start the app, tell the user to open the **iOS Simulator** panel
  to see it.

## Requirements

- Run `xcrun` and `axe` on the Mac machine that has the simulators. The bb
  server can be on another computer; the panel finds the Mac by itself. If
  your thread runs on a machine without `xcrun` (for example Linux), tell the
  user. Do not try to install Xcode there.

- Xcode with an iOS simulator runtime.
- AXe for the screen and input: `brew install cameroncooke/axe/axe`.
