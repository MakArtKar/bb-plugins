# bb-plugin-file-tree

Adds two entries to the thread right panel's **New tab → Actions** list:

- **Files** — file tree of the thread's environment. Directories load on
  expand; a click on a file opens it in BB's preview.
- **Last step** — diff of the workspace before and after the latest agent turn.

## How "Last step" works

- Before a thread starts a turn, the `message.dispatch` hook snapshots the
  workspace (timeout 20 s; on failure the message still goes through).
- When the thread goes idle or the turn fails, a second snapshot closes the step.
- While the turn runs, the panel compares the "before" snapshot with live files.

Snapshots live in a shadow git repository per environment under the plugin's
host data dir (`snapshots/<environment>.git`). The workspace's own `.git` is
never touched. `.gitignore` rules apply, plus default excludes such as
`node_modules/`, `.venv/`, and `__pycache__/`.

Limits: 300 files, 256 KiB per file patch, 4 MiB total.

## Develop

    bb plugin build && bb plugin reload file-tree
