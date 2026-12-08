# bb-plugin-onboarding-tour

A two-minute guided tour of bb for people who are new to it. It runs over
the real app: everything except one element is dimmed, a caption next to
that element explains it, and a fake cursor moves to it and clicks. In the
composer the cursor types a sample task into the real message box and
erases it when the tour moves on.

The tour never sends a message, creates a thread, changes a setting or
presses a control that changes data. Where a click would change something, a
small animated example inside the caption shows what would happen (the agent
at work, a queued message, who is here, the access menu).

Text is in Russian and English. A button with a graduation cap next to the
account item in the sidebar footer (tooltip «Обучение») replays the tour.

## Steps

| # | Step | Points at | Fallback |
|---|---|---|---|
| 1 | Welcome | — | centred |
| 2 | Threads and projects | all `[data-sidebar="content"] [data-sidebar="group"]` | `[data-sidebar="content"]`, the sidebar; phone: `button[data-sidebar="trigger"]` |
| 3 | New thread (cursor clicks, the new-thread screen opens) | `[data-sidebar-header-slot] button[aria-keyshortcuts$="Shift+O"]` | any header-slot button; phone: centred |
| 4 | Composer (cursor types a sample task) | `[data-app-composer-role="primary"] [data-composer-box]` | the composer shell |
| 5 | Agent, model, thinking level | `button[aria-keyshortcuts$="Shift+M"]` in the composer | centred, says where it is |
| 6 | Whose agent account works * | `[data-composer-account]` | centred |
| 7 | Who sees the thread * | `[data-thread-access-picker]` | centred |
| 8 | What happens after sending | the composer | centred |
| 9 | Working together * | `[data-thread-header-presence]` | `[data-message-author]`, `[data-sidebar-thread-creator]`, centred |
| 10 | Hide a thread or make it read-only * | `[data-thread-header-access-button]` | `[data-thread-header-access]`, `[data-thread-info-access]`, `[data-sidebar-thread-access]`, centred |
| 11 | Right panel | the open panel's tab row | `button[aria-keyshortcuts$="+J"]` |
| 12 | People (opens Settings → People) * | the people list in `[data-people-settings]` | `[data-people-settings]` |
| 13 | Interface language | `[data-footer-item*="russian"]` | step left out without that plugin |
| 14 | Finish: the tour button | `[data-footer-item="plugin:<id>/onboarding-tour"]` | the footer's More button; phone: the sidebar trigger |

\* Only while bb shows people (multiplayer on, two people or more).

Selectors use `data-*` attributes and `aria-keyshortcuts`, never visible text
or `aria-label`, because a translation plugin rewrites those. A target counts
only when it is on screen and not covered (a hit test that looks through the
tour). When no candidate is found within 2.6 seconds the caption is centred
and says where the control is. No step moves on by itself: every step waits
for Next.

Caption placement (`lib/placement.ts`):

- Wide screens: beside the target, on the first side that fits (below,
  above, right, left).
- Phones (width ≤ 640), screens lower than 560 px (landscape phones), and wide
  screens where no side fits: full width (max 480 px) above or below the
  target, whichever side has more room. The caption is capped to that room and
  its text scrolls, so it does not cover the target or its spotlight. A target
  taller than half the screen gets a short caption docked to the far edge of
  the larger side.
- When neither side has room for a minimal caption (header, two lines,
  buttons), the target is scrolled to the top or bottom edge, whichever leaves
  more room.
- The free area excludes the safe-area insets, `--bb-safe-area-bottom` (the
  native shell's bottom bar) and the part of the layout viewport the on-screen
  keyboard hides (`visualViewport`).

Navigation: step 3 opens the new-thread screen, step 12 opens Settings →
People, and the last steps return to the page the tour started on. Closing
the tour early also returns there.

## Seen state and auto start

- The tour starts by itself once for each person, on their first visit, when
  the main app is on screen: not on a sign-in or approval-waiting screen
  (markers in `lib/ready.ts`), not while a dialog is open, not in a hidden tab.
- "Seen" is stored per person in plugin KV (`seen:<personId>`). The `state`
  and `mark_seen` RPCs key it by the person the request acts for
  (`bb.experimental_people.current()` of the multiplayer bb). Without a
  person, the browser's localStorage (`bb-onboarding-tour:seen`) keeps it.
- It is marked when the tour starts, so a tour closed half-way does not come
  back. The footer button replays it any time.
- `bb onboarding-tour status` lists who has seen it; `bb onboarding-tour
  reset [--person <id>] [--all]` makes it start again on the next visit.
- Setting `autoStart` (default on) turns the automatic start off:
  `bb plugin config onboarding-tour set autoStart false`.

## Button placement

On install, the plugin inserts its footer key right after `builtin:account`
in the server-synced `sidebar.footerOrder` UI preference (`bb.onInstall`).
It moves nothing else and does nothing when the owner already placed or hid
the button. Move it later with the footer's Customize menu.

## Language

The first of: the RU/EN switch in the caption (saved in localStorage
`bb-onboarding-tour:lang`); a language plugin's choice on `<html>`
(`data-bb-ui-lang`, `data-bb-russian-lang`, `data-bb-lang`) or in localStorage
(`bb-ui-lang`, `bb-russian-full:lang`, …; value `ru`/`en` or JSON with
`lang`); bb's own labels on screen being in Russian (the "Русский (весь
интерфейс)" plugin translates them); English when the browser's first
language is English; else Russian. Every tour node has `translate="no"` and
`data-bb-russian-skip`, so translation plugins leave it alone.

## How it is built

- `app.tsx` registers an app overlay (the tour host) and the footer action.
  While the tour is closed the host renders nothing and its store does not
  change, so the app never re-renders because of it.
- `components/Tour.tsx` draws the tour in a portal on `<body>`, in the
  browser's top layer where supported. One `requestAnimationFrame` loop moves
  the dimmed layer (an SVG path with a rounded hole), the ring, and the
  caption; it reads layout first, then writes only the tour's own styles. On
  close everything goes: nodes, timers, listeners, and the composer draft is
  put back as it was.
- Typing uses the SDK composer handle (`useComposer().replace`). A draft the
  person already wrote is never touched; the caption then types the example
  in its own box.
- `prefers-reduced-motion`: no glide, pulse or typing animation; text appears
  at once.
- Keyboard: → or Enter for next, ← for back, Esc to close.
- The people hooks (`experimental_usePeople`, `experimental_useCurrentPerson`)
  exist only in the multiplayer bb; elsewhere the people steps are left out.
- The animated examples show only the current person and made-up people
  (Маша, Миша, Анна). They never list other real people of the server, so
  test or pending accounts do not appear in the tour.

## Build

```sh
npm ci
npm test
npm run typecheck
bb plugin build .
bb plugin install "$PWD" --yes
```
