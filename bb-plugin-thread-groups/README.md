# bb-plugin-thread-groups

bb's sidebar thread list with group tiles on top. Split projects and threads
into groups (ML research, documents, daily tasks, ...) and switch between them
with one click.

- A row of tiles sits above the thread list and stays visible while the list
  scrolls. Each tile shows an icon and a short label; hover shows the full
  name, project and thread counts, and activity.
- **All** shows everything. A group shows its projects with all their threads,
  its loose threads (threads outside a project), and anything not filed yet.
- A dot on a tile marks activity in that group: amber waits for input, red is
  an unread error, pulsing blue is an agent working, gray is unread.
- **Move to group** in a project's menu or a loose thread's actions menu files
  it. Right-click a tile to edit, reorder, or delete it; **+** creates a
  group.
- New projects and loose threads join the active group. Opening a thread from
  another group switches the tiles to that group.
- After a change to the active group, the groups, or the assignments, the
  plugin tells [bb-plugin-group-tasks](../bb-plugin-group-tasks) to refresh
  its project filter. Nothing happens when that plugin is not installed.
- Navigation rail items can be limited to some groups: right-click a rail item
  → **Show in groups**, or right-click a tile → **Navigation rail**. Items
  outside the active group move into the rail's **More** menu. Each rail icon has a caption, and long titles can get
  a short label.
- `bb thread-groups groups ...` and `bb thread-groups nav ...` manage groups
  and rail items from the CLI; see `skills/thread-groups/SKILL.md`.

## Fork

The list is a fork of bb's bundled `thread-list` plugin at tag
`desktop-v0.46.0` (MIT, see `LICENSE`), made with the procedure in bb's
`docs/forkable-plugins.md`. The group feature lives in `shared/groups.ts`,
`server-groups.ts`, and `app/groups/`; the list itself changes only in
`app/model/use-sidebar-data.ts` (the group filter), the project menu,
`shared/preferences.ts` (`thread-groups/move` instead of `thread-list/move`),
and `app.tsx`. Loose threads get **Move to group** from a thread action,
`app/groups/moveToGroupThreadAction.tsx`. To take a newer bb list, apply the
upstream changes of `plugins/thread-list` between two bb releases, then update
the tag above:

```sh
scripts/sync-upstream.sh desktop-v0.46.0 desktop-v<new> --dry-run
scripts/sync-upstream.sh desktop-v0.46.0 desktop-v<new>
```

The script fetches only the two tags from GitHub. Hunks that do not apply are
left as `*.rej` files. It does not update the vendored registry items: copy
new or changed items from `packages/plugin-registry/r/*.json` at the new tag,
and set `@get-bb/plugin-sdk` to the version in
`packages/plugin-sdk/package.json` at that tag.

bb 0.46 draws the navigation as its own icon rail and no longer lets a plugin
replace it. The plugin keeps three things for it:

- `server-nav-rail.ts` limits rail items to thread groups (the
  `navigationGroups` preference). When the active group changes, it moves the
  items outside the group into the rail's **More** menu through bb's
  `sidebar.visiblePluginPanels` setting, and puts back what the previous group
  moved. Items you hide yourself stay hidden.
- `app/groups/NavRailLabels.tsx` adds a caption under each rail icon: the
  item's title, or a short label from the `navigationLabels` preference. bb
  has no API for this, so it is CSS on the rail's markup (`data-testid`,
  `data-nav-rail-item`, `aria-label`). If bb changes that markup, the rail
  shows bare icons again.
- `app/groups/RailItemGroupsMenu.tsx` adds **Show in groups** to bb's
  right-click menu of a rail item, the same way: it notes which
  `data-nav-rail-item` was right-clicked and appends a section to bb's menu
  labelled `<title> panel options` or `<title> options`.

With the plugin installed, bb's Automatic thread list setting picks it over the
bundled list. To go back, disable this plugin or run
`bb settings ui set sidebar.threadListProvider thread-list/thread-list`.

Development: `npm install --legacy-peer-deps`, `npx vitest run`,
`bb plugin build .`, `bb plugin install ~/bb-plugins/bb-plugin-thread-groups --yes`.
