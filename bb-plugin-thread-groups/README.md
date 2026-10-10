# bb-plugin-thread-groups

bb's sidebar thread list with group tiles on top. Split projects and threads
into groups (ML research, documents, daily tasks, ...) and switch between them
with one click.

- A row of tiles sits between the plugin navigation and the thread list and
  stays visible while the list scrolls. Each tile shows an icon and a short
  label; hover shows the full name, project and thread counts, and activity.
- **All** shows everything. A group shows its projects with all their threads,
  its loose threads (threads outside a project), and anything not filed yet.
- A dot on a tile marks activity in that group: amber waits for input, red is
  an unread error, pulsing blue is an agent working, gray is unread.
- **Move to group** in a project's or loose thread's menu files it. Right-click
  a tile to edit, reorder, or delete it; **+** creates a group.
- New projects and loose threads join the active group. Opening a thread from
  another group switches the tiles to that group.
- The plugin also renders the sidebar navigation rows. A row's menu has
  **Show in groups** (all groups or a chosen set); rows outside the active
  group move into **More**. By default every row shows in every group.
- After a change to the active group, the groups, or the assignments, the
  plugin tells [bb-plugin-group-tasks](../bb-plugin-group-tasks) to refresh
  its project filter. Nothing happens when that plugin is not installed.
- `bb thread-groups groups ...` and `bb thread-groups nav ...` manage groups
  and navigation rows from the CLI; see
  `skills/thread-groups/SKILL.md`.

## Fork

The list is a fork of bb's bundled `thread-list` plugin at tag
`desktop-v0.45.0` (MIT, see `LICENSE`), made with the procedure in bb's
`docs/forkable-plugins.md`. The group feature lives in `shared/groups.ts`,
`server-groups.ts`, and `app/groups/`; the list itself changes only in
`app/model/use-sidebar-data.ts` (the group filter), the project and thread
menus, and `app.tsx`. To take a newer bb list, apply the upstream
changes of `plugins/thread-list` between two bb releases, then update the tag
above:

```sh
scripts/sync-upstream.sh desktop-v0.45.0 desktop-v<new> --dry-run
scripts/sync-upstream.sh desktop-v0.45.0 desktop-v<new>
```

The script fetches only the two tags from GitHub. Hunks that do not apply are
left as `*.rej` files.

With the plugin installed, bb's Automatic thread list setting picks it over the
bundled list, and the Automatic navigation setting picks its navigation over
bb's. To go back, disable this plugin, or run
`bb settings ui set sidebar.threadListProvider thread-list/thread-list` and
`bb settings ui set sidebar.navigationProvider navigation/navigation`.

The navigation in `app/navigation/` is a copy of bb's bundled `navigation`
plugin at the same tag; the group filter and the **Show in groups** menu are
`app/navigation/NavigationGroupsMenu.tsx` plus small edits in
`Navigation.tsx`. `scripts/sync-upstream.sh` covers only the thread list; for
the navigation, diff `plugins/navigation/app` between bb tags by hand.

Development: `npm install --legacy-peer-deps`, `npx vitest run`,
`bb plugin build .`, `bb plugin install ~/bb-plugins/bb-plugin-thread-groups --yes`.
