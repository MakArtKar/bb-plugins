---
name: thread-groups
description: "Manage sidebar thread groups (the tiles above the thread list: ML research, documents, daily, ...): list, add, edit, remove, assign projects or loose threads, and switch the active group. Also the thread list's layout preferences: organization mode, sort, section order, hidden and collapsed groups, row actions."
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

In the app, file items with **Move to group** in a project's or a loose
thread's menu (right-click). Right-click a tile to edit, reorder, or delete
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

The plugin also renders the sidebar navigation rows (New thread, Plugins,
Skills, plugin panels). Each row's menu (⋯ or right-click) has **Show in
groups**: All groups, or any set of groups. Clicking All groups while
every group is checked clears them all, so the row shows only under All;
clicking it otherwise checks every group. Rows outside the active group move
into **More**, where **Show in <group>** brings one back. Every row shows in
every group until limited; New thread always shows.

```sh
bb thread-groups nav list [--json]
bb thread-groups nav set <item> <all|none|group,group,...>
```

Item ids are `<pluginId>/<panelId>` for plugin panels (`gpu-monitor/gpus`,
`ml-watch/runs`, `linear/linear`, `usage-page/usage`) and `__bb__/<item>` for
bb's rows (`__bb__/extensions` is Plugins, `__bb__/skills`,
`__bb__/automations`). `none` keeps the row only under All. Deleting a group
returns rows limited to just that group to every group.

The groups are the `groups`, `groupAssignments`, `navigationGroups`, and
`activeGroup` preferences below; the active group is shared by every window.

# Layout preferences

The Thread groups plugin owns the sidebar's layout state. Read it with
`bb thread-groups prefs list --json`; keys are `groups`, `groupAssignments`, `navigationGroups`, `activeGroup`, `showProviderIcons`, `threadLifecycles`, `organizationMode`,
`environmentGrouping`, `chronologicalSort`, `sortDirection`, `sectionOrder`,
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
hover, left to right before its actions menu. Choose from `split`, `copyLink`, `read`,
`pin`, `move` (opens a section menu), `rename`, and `archive`; the default is `'["archive"]'` and `'[]'`
leaves only the menu. For example,
`bb thread-groups prefs set rowActions '["pin","archive"]'`. In the app, a thread
row's actions menu has Customize row actions, which previews the row's three
action slots; each slot picks an action or Hide, and filled slots drag to reorder.

Organize → Rows → Provider icons toggles the icon before each thread title.
`showProviderIcons` defaults to `false`; use
`bb thread-groups prefs set showProviderIcons true` to show them. Unknown
provider ids have no icon.

New threads inherit the sidebar group where creation was invoked. Pinned
creates pinned threads; custom sections supply their section; project, machine,
and general thread groups start unsectioned and unpinned. Environment rows
reuse their environment and the containing group's placement. In Pinned,
they retain the group's common underlying section for unpinning; mixed-section
groups use no underlying section.
