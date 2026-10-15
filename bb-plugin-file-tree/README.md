# bb-plugin-file-tree

Adds two entries to the thread right panel's **New tab → Actions** list:

- **Files** — file tree of the thread's environment. Directories load on
  expand; a click on a file opens it in BB's preview. The eye button next to
  **Refresh** shows or hides dotfiles (hidden by default; `.git` and
  `.DS_Store` stay hidden).
- **Review** — git diffs of the workspace and its submodules, with per-file
  approval and line comments that go to the thread. (Before it was named
  **Changes**; the action id is still `changes`, so open tabs keep working.)

## Review

The tab has two selectors:

- **Repository** — the workspace or one of its submodules (nested submodules
  too). It shows only when the workspace has submodules. When you switch the
  repository, the selected mode stays. A selected commit falls back to
  **All changes**.
- **Mode**:
  - **All changes** — merge base with the base branch → working tree,
    untracked files included.
  - **Committed changes** — merge base → `HEAD`.
  - **Uncommitted changes** — `HEAD` → working tree, untracked files included.
  - **Last step** — the workspace before and after the latest agent turn.
  - One commit from the list — that commit against its first parent.

The base branch of the workspace is the one BB's Diff tab uses (the
environment's merge-base branch, else its base branch, else the default
branch). A submodule's base is the commit that the parent repository pinned at
its own base, so the submodule diff explains the parent's submodule pointer
change. If the parent's base does not have the submodule, the submodule's
default branch (`origin/HEAD`, `main`, `master`) is the base.

The selection and the open or closed state of each file are kept per thread.
Diffs with more than 10 files start collapsed. The button next to **Refresh**
collapses all files; when all files are collapsed, it expands them all.

BB's built-in **Diff** tab is not changed: plugins cannot extend or hide it.

Git diffs are read-only. Untracked files enter the diff through a temporary
copy of the index, and git writes its scratch objects to a temporary
directory, not to the repository.

### Approve files

Each file header has a checkbox. Check it when you have reviewed the file:
the file collapses and the summary line counts it (`3/7 approved`).

- An approval belongs to the file's diff in the selected repository and mode.
- When the diff of an approved file changes, the checkbox clears and the file
  shows **changed**. Review it again and check it again.
- Approvals are kept per thread in the browser's local storage.

### Comment on lines

1. Click a line number to select the line. Shift+click another line to select
   a range.
2. Type the comment and click **Add to thread** (or press ⌘↵ / Ctrl+↵).
3. The comment goes to the thread's message box, together with the file path,
   the line numbers, and the selected lines as a `diff` block. Edit the
   message if necessary, add more comments, and send it.

The comment stays on its line as a note while the line keeps its number and
text. Removing a note does not change the thread.

A thread panel cannot write to the message box, so the plugin mounts an
invisible composer action that receives the comments
(`src/view/comments.ts`). When the thread's message box is not open (for
example, the Review tab of a task in the Tasks plugin), the comment waits in
local storage and appears when the thread's message box opens.

BB's diff component has no line callbacks, so the plugin draws the diff
itself. Syntax highlighting uses Shiki with BB's current code theme
(`src/view/highlight.ts`). The plugin bundle is one file, so it includes only
common grammars: Python, TypeScript/TSX, JavaScript/JSX, JSON, Markdown, shell,
YAML, TOML, CSS, HTML, Rust, Go, C, Java, and SQL. Other files and diffs with
more than 5,000 lines show plain text.

Limits: 300 files, 20,000 changed lines or 256 KiB per file patch, 4 MiB total.

## How "Last step" works

- Before a thread starts a turn, the `message.dispatch` hook snapshots the
  workspace and each checked-out submodule (timeout 20 s; on failure the
  message still goes through).
- When the thread goes idle or the turn fails, a second snapshot closes the step.
- While the turn runs, the panel compares the "before" snapshot with live files.

Snapshots live in a shadow git repository per environment under the plugin's
host data dir (`snapshots/<environment>.git`); each submodule has its own index
file and refs there. The workspace's own `.git` is never touched. `.gitignore`
rules apply, plus default excludes such as `node_modules/`, `.venv/`, and
`__pycache__/`.

## Develop

    bb plugin build && bb plugin reload file-tree

The Files and Review panels live in `src/view` (package `file-tree-view`),
so other plugins can bundle them: the Tasks plugin shows them in a thread tab
of its task side panel. `ReviewView` reads data through a
`FileTreeChangesClient`; this plugin passes its own RPC, another plugin calls
`changes` through `sdk.plugins.callRpc`. Keep the view free of runtime
imports other than React, the plugin SDK, and the `@/` UI components.
