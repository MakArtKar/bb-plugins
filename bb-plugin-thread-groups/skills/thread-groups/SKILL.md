---
name: thread-groups
description: "Manage sidebar thread groups (the tiles above the thread list: ML research, documents, daily, ...): list, add, edit, remove, assign projects or loose threads, and switch the active group; limit navigation rail items to groups and give rail icons short captions. Also the thread list's layout preferences: organization mode, sort, section order, hidden and collapsed groups, row actions."
---

# Thread groups

The Thread groups plugin replaces bb's sidebar thread list with the same list
plus a row of group tiles at its top. A tile shows the group's icon and short
label; hovering shows its name, project and thread counts, and activity. A dot
on a tile marks activity in that group: amber waits for input, red is an
unread error, pulsing blue is an agent working, gray is unread.

Clicking a tile filters the list to that group; **All** shows everything.
Projects belong to a group, and every thread in a project follows it. Threads
outside a project (the **Threads** bucket) each carry their own group. Child
threads follow their root thread. Anything without a group shows in every
group until it is filed.

In the app, file items with **Move to group** in a project's menu or a loose
thread's actions menu (right-click). Right-click a tile to edit, reorder, or delete
it; **+** creates one. A project or loose thread that appears while a group is
active joins that group. Opening a thread from another group switches the
tiles to its group.

```sh
bb thread-groups groups list [--json]
bb thread-groups groups add <name> [--id <id>] [--label <text>] [--icon <icon>] [--color <color>]
bb thread-groups groups edit <id> [--name <name>] [--label <text>] [--icon <icon>] [--color <color>]
bb thread-groups groups remove <id>
bb thread-groups groups assign <group|none> <proj_…|thr_…> [...]
bb thread-groups groups use <group|all>
```

`assign` takes project ids (`proj_…`) and ids of threads outside a project
(`thr_…`); a thread inside a project follows the project, so assigning it has
no effect. `none` clears the assignment. Removing a group leaves its members
without a group. Icons: flask, brain, file-text, book, graduation-cap,
briefcase, sun, calendar, house, heart, wrench, code, terminal, bot, rocket,
lightbulb, star, globe, users, mail, wallet, cart, plane, dumbbell, music,
camera, palette, gamepad, leaf, coffee, folder, layers. Colors: gray, blue,
sky, teal, green, lime, amber, orange, red, pink, violet, indigo. The tile
label holds at most 12 characters and defaults to the name's first word.

bb's navigation rail (Plugins, Skills, Automations, plugin panels such as
GPUs or Tasks) follows the active group too. An item limited to some groups
moves into the rail's **More** menu in every other group; items without a
limit show in every group. In the app, right-click a rail item: its menu
ends with **Show in groups** (All groups or any set of groups; **only** on a
group's row keeps the item in just that group). Or right-click a group tile
and open **Navigation rail**: checked items show in that group. Each rail icon has a
caption: the item's title, or a short label of at most 12 characters.

```sh
bb thread-groups nav list [--json]
bb thread-groups nav set <item> <all|none|group,group,...>
bb thread-groups nav label <item> <label|default>
```

Item ids are `<pluginId>/<panelId>` for plugin panels (`gpu-monitor/gpus`,
`ml-watch/runs`, `group-tasks/tasks`, `workflow-graph/workflows`) and
`__bb__/<item>` for bb's items (`__bb__/extensions` is Plugins,
`__bb__/skills`, `__bb__/automations`); `bb settings ui get
sidebar.pluginPanelOrder` lists them all. `none` keeps an item only under All.
`nav label` also takes `__bb__/home`, `__bb__/more`, and `__bb__/settings`.
Deleting a group returns items limited to just that group to every group.

The groups are the `groups`, `groupAssignments`, `navigationGroups`,
`navigationLabels`, and `activeGroup` preferences below; the active group is
shared by every window.

# Layout preferences

The Thread groups plugin owns the sidebar's layout state. Read it with
`bb thread-groups prefs list --json`; keys are `groups`, `groupAssignments`, `navigationGroups`, `navigationLabels`, `activeGroup`, `showProviderIcons`, `threadLifecycles`, `organizationMode`,
`environmentGrouping`, `groupByReadStatus`, `chronologicalSort`, `sortDirection`, `sectionOrder`,
`manualSectionOrder`, `machineSectionOrder`, `hiddenGroups` (including the
built-in `threads` group), `rowActions`,
`collapsedSections`, `collapsedProjects`, `collapsedThreads`,
`collapsedEnvironments`, `collapsedThreadSections`, and `collapsedMachines`.

```sh
bb thread-groups prefs list [--json]
bb thread-groups prefs get <key> [--json]
bb thread-groups prefs set <key> <value> [--json]
bb thread-groups prefs reset <key> [--json]
```

`set` takes JSON; a bare word is read as a string, so
`bb thread-groups prefs set organizationMode machine` and
`bb thread-groups prefs set manualSectionOrder '["pinned","sections","threads"]'`
both work. A value the key's schema rejects fails with
`invalid_preference_value` and leaves the stored value alone. Every open
window applies a change immediately. Sections themselves and a thread's
section are bb core state: use `bb thread section` and `bb thread update`.

On first load the plugin copies any non-default `sidebar.*` values from
`bb settings ui` once; after that the two are independent.

The header's Filter menu selects Active, Archived, or both; at least one must
remain selected. `bb thread-groups prefs set threadLifecycles '["archived"]'`
shows archived threads, and `'["active","archived"]'` shows both. The default
is `'["active"]'`. Archived results load in pages; use Show more at the end
of the list. The same preference is available through `setPreference` RPC.

`rowActions` picks up to three quick-action buttons a thread row shows on
hover, left to right before its actions menu, as thread action keys: bb's
`bb--core/split`, `bb--core/copyLink`, `bb--core/read`, `bb--core/pin`,
`bb--core/rename`, `bb--core/archive`, `bb--core/delete`, the list's
`thread-groups/move` (opens a section menu) and `thread-groups/moveToGroup`
(opens a group menu for a loose thread), or another plugin's
`<pluginId>/<actionId>`. Bare legacy ids such as `archive` and `core/<id>`
keys still work. The default is `'["bb--core/archive"]'` and `'[]'` leaves
only the menu. For example,
`bb thread-groups prefs set rowActions '["bb--core/pin","bb--core/archive"]'`.
In the app, a thread
row's actions menu has Customize row actions, which turns that row's quick
actions into three editable slots in place; each slot picks an action, a filled
slot can Hide, and filled slots drag to reorder. Done, Escape, or a click
elsewhere finishes.

Organize → Rows → Provider icons toggles the icon before each thread title.
`showProviderIcons` defaults to `true`; use
`bb thread-groups prefs set showProviderIcons false` to hide them. Unknown
provider ids have no icon.

Organize → Groups → By read status lists threads that show the unread dot above
the rest, keeping the selected sort within each group. `groupByReadStatus`
defaults to `false`; use `bb thread-groups prefs set groupByReadStatus true` to
turn it on. Parents start collapsed while it is on, without changing
`collapsedThreads`, and `environmentGrouping` is ignored. The open thread keeps
its place until another thread is opened.

New threads inherit the sidebar group where creation was invoked. Pinned
creates pinned threads; custom sections supply their section; project, machine,
and general thread groups start unsectioned and unpinned. Environment rows
reuse their environment and the containing group's placement. In Pinned,
they retain the group's common underlying section for unpinning; mixed-section
groups use no underlying section.
