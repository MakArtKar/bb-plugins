# bb-plugin-group-tasks

bb's Tasks tracker with a thread-groups filter. When a group tile is active in
[bb-plugin-thread-groups](../bb-plugin-thread-groups), the Tasks panel shows
only the tracker projects of that group.

- A tracker project belongs to the group of its linked bb project
  (`--link-bb-project`, or **Linked bb project** in the UI).
- The rule matches the thread list: the active group shows its own projects
  plus everything without a group. Tracker projects without a linked bb
  project and bb projects that are not in a group show in every group.
- **All** in thread-groups shows every project.
- The filter applies to the project list in the Tasks navigation, the
  **All tasks** and **Active** lists, and their counts. A line at the top of
  the navigation names the active group and the number of hidden projects.
- Project pages, task pages, `::task` cards, dialogs, the `bb tasks` CLI, and
  the open-task count next to **Tasks** in the sidebar are not filtered.

Without thread-groups, the plugin works like the built-in Tasks.

## Mentions

The task editor (description, comments, new-task dialog) offers the same
mentions as the thread composer:

- `@` lists tasks and threads. After you type a query, it also lists files
  and folders of the linked bb project, skills, bb projects, sections, and
  items of other plugins' mention providers.
- `$` lists skills. `#` lists plugin providers that use `#`, such as Linear.
- Without a linked bb project, the editor offers no files, and skills come
  from the personal project.

The markdown stores each mention as a link with a `bb…://` scheme
(`shared/mention-links.ts`). `bbtask://` and `bbthread://` are the upstream
forms; the fork adds `bbproject://`, `bbsection://`, `bbfile://`, `bbdir://`,
`bbskill://`, and `bbplugin://`.

- Delegation and comment notifications send the text with bb's native
  mentions (`@thread:thr_…`, `@path`, `$skill`, plugin mentions). bb then
  attaches the context of mentioned tasks and plugin items, as for a message
  from the composer. If a plugin item cannot be resolved, the plugin sends
  again without plugin mentions.
- `bb tasks show` and the `@task` mention context print the same tokens.
  `--json` keeps the stored links.
- Files and skills come from the `searchMentionResources` RPC
  (`mentions/resources.ts`). Skills are listed for the providers of the
  presets, or for the first available provider when there are no presets.
  Other plugins' items come from bb's `/api/v1/plugins/mentions/search`.

## Core thread

Each task can have one core thread. It owns the task record: it keeps the
description current, writes the report, and dispatches and reviews worker
threads.

- Start it with **Start core thread** in the task's right rail, or with
  `bb tasks core TASK-1 [--preset <name>]`. The button uses the last dispatch
  preset; its menu picks another preset or opens **Edit presets…**. The CLI
  uses the first preset by name when `--preset` is omitted. When the core
  thread exists, both open it or print its id.
- The core thread runs where its preset says, like a worker: the preset's
  environment, base branch, and machine. bb creates it with
  `visibility: "hidden"`, so it is not in the project sidebar. The task page
  is its entry point. Workers it dispatches are visible as usual.

## Preset machine

A preset without a machine runs on the machine of the linked bb project's
default checkout. With a machine set, it runs there; the project needs a
checkout on that machine. **Project default** uses bb's project default when
that machine is bb's primary machine, and a new worktree from the default
branch otherwise, because bb resolves its project default on the primary
machine only. **Edit presets** in Manage and **Edit presets…** in the
dispatch and core thread menus open one editor with a picker for the preset
to edit.

- On the task page, threads and workflows open as tabs in a resizable panel
  to the right of the task: the core thread, agent thread cards, workflow
  cards, and thread links in the description and comments. Several tabs can
  be open at once; opening an open item selects its tab. Each task has its
  own tabs, stored in localStorage (`bb-tasks:side-panel:<taskId>`), so they
  come back when the task opens again. A button opens the active tab as a
  page. The **Task** panel inside a thread still navigates to the thread.
- A thread tab follows the thread page. Its icon strip starts with **Chat**,
  then shows the thread's own right-panel tabs (cmd+J on the thread page).
  They come from `sdk.threads.tabs`, the same server list the thread page
  uses, so a tab opened or closed in either place changes both (the list is
  refetched every 3 s). Only the selected tab is local
  (`bb-tasks:thread-tab:<threadId>`).
  - Drawn here: **Info**, **Changes** (bb's git diff, with Commit),
    **Terminal** (the thread's terminal, xterm.js over `sdk.terminals`),
    **Browser** (a screenshot of the thread's bb browser tab, refreshed every
    1.5 s; a plugin cannot embed a live tab), side chats, and the panels of
    plugins in this repo: **Task**, **Workflow** (workflow-graph, through its
    `list` and `get` RPC), **Files** and **Changes** (file-tree, from the
    bundled `file-tree-view` package and its `changes` RPC).
  - Any other tab (another plugin's panel, a file preview) shows a card with
    **Open beside**, which opens the thread as a bb split pane with its own
    cmd+J panel. A plugin cannot list or mount other plugins' panels.
  - **+** adds a terminal, a browser tab, Info or Changes if closed, the
    panels of running plugins from the list above, one of the thread's
    running terminals, or **More on the thread page…** (open beside).
  - The expand button makes the side panel fill the page.
  - File links in the chat (`/abs/path`, `file://`, `vscode://file/`,
    paths relative to the workspace, with `:12` or `#L3-L9`) open bb's file
    preview in the right panel of the Tasks page (cmd+J). Folder links open
    there too, as on the thread page; a bare path without an extension or a
    trailing `/` counts only inside the workspace, since it can be an app
    route. bb gives an
    embedded `ThreadChat` no file-link handler, so without this it opened
    them in the browser (`views/detail/thread-tools/file-links.ts`).
- `task_threads.role` is `core` or `worker` (schema migration 9). The
  **Agent threads** list on the task page shows only workers.
  `bb tasks threads` and `bb tasks show` print a ROLE column.

## How the filter works

- `groups/server.ts` registers two RPC methods. `groupFilter` reads
  `listPreferences` from thread-groups through `bb.sdk.plugins.callRpc` and
  returns the active group and the bb projects to hide.
  `threadGroupsChanged` publishes `groups:changed` to the app.
- thread-groups calls `group-tasks.threadGroupsChanged` after it saves
  `activeGroup`, `groups`, or `groupAssignments`. The app then reads the
  filter again (`groups/use-group-filter.ts`).

## Install

The fork replaces the built-in plugin. Both register the `bb tasks` command,
the `tasks` skill, and the `::task` directive, so disable the built-in first:

```sh
bb plugin disable tasks
cd ~/bb-plugins/bb-plugin-group-tasks
npm install --legacy-peer-deps
bb plugin build .
bb plugin install ~/bb-plugins/bb-plugin-group-tasks --yes
```

The build bundles the workflow graph view from the sibling
`bb-plugin-workflow-graph/src/view` folder and the Files and Changes panels
from `bb-plugin-file-tree/src/view` (both `file:` devDependencies), so keep
the plugin folders of this repo side by side. The workflow-graph plugin itself
is optional at runtime: without it the task page hides its Workflows section.

The fork has its own plugin id (`group-tasks`) and its own database. It does
not see data from the built-in plugin.

## Fork

This is a copy of bb's bundled `tasks` plugin at tag `desktop-v0.46.0` (MIT,
see `LICENSE`), made with the procedure in bb's `docs/forkable-plugins.md`:
the component registry items under `components/ui/`, `components/ui/hooks/`,
`hooks/`, and `lib/` are vendored, and `@/*` maps to `./*`.

Changes to the upstream files:

- `server.ts` calls `registerGroupFilter`.
- `shell/navigation-panel.tsx` and `shell/sidebar.tsx` filter the project
  list and show the group line. **New project** stays in the navigation when
  the group hides every project.
- `views/list/index.tsx` filters **All tasks** and **Active**.
- `shared/plugin-id.ts` holds the plugin id. `shared/attachments.ts` and
  `views/detail/attachments.tsx` use it in attachment URLs.
  `cli/cli.test.ts` and `views/manage/manage.test.tsx` expect these URLs.
- Mentions: `editor/extensions.ts`, `editor/tasks-editor.tsx`,
  `shell/data.ts` (`useMentionItems`), `shared/contract.ts`, `api/index.ts`,
  `delegate/index.ts`, `steer/index.ts`, `mentions/index.ts`, `cli/index.ts`,
  `views/detail/index.tsx`, `views/activity/task-activity.tsx`,
  `views/manage/new-task-dialog.tsx`, the tasks skill, and their tests. The
  new files are `shared/mention-links.ts`, `mentions/resources.ts`,
  `mentions/prompt.ts`, and `shell/mention-sources.ts`.
- `package.json` and `tsconfig.json` are rewritten for a standalone package.
  This README replaces the upstream one.

To take a newer bb release, apply the upstream changes of `plugins/tasks`
between two tags, then update the tag above:

```sh
scripts/sync-upstream.sh desktop-v0.46.0 desktop-v<new> --dry-run
scripts/sync-upstream.sh desktop-v0.46.0 desktop-v<new>
```

Hunks that do not apply stay as `*.rej` files. The hunks for `README.md`,
`package.json`, and `tsconfig.json` are expected to fail. The script does not
update the vendored registry items: copy new or changed items from
`packages/plugin-registry/r/*.json` at the new tag, and set
`@get-bb/plugin-sdk` to the version in `packages/plugin-sdk/package.json` at
that tag.

Development: `npm install --legacy-peer-deps`, `npx tsc --noEmit`,
`npx vitest run`, `bb plugin build .`, `bb plugin reload group-tasks`.
