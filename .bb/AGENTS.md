# bb-plugins: development rule

The bb server runs on Hetzner (machine `hetzner`, user `bb`, SSH alias
`hetzner-bb`). It loads each plugin from a checkout on that server:
`/home/bb/bb-plugins/bb-plugin-<name>` (branch `main`). Paths on the Mac,
including your worktree and `~/bb-plugins`, are not visible to the server.
`scripts/install-on-server.sh` builds and installs a plugin there.

Run the commands below from your worktree on the Mac. The Mac checkouts have a
git remote `hetzner` (`hetzner-bb:bb-plugins`); add it if it is missing:
`git remote add hetzner hetzner-bb:bb-plugins`.

For each change to a plugin, use this workflow:

1. **Make the change** in your worktree. Commit it on the thread branch.
2. **Show it for review in bb.**
   - Push the branch to the server, then build and install the plugin from it:
     ```sh
     git push -f hetzner HEAD:<branch>
     ssh hetzner-bb 'bash -s --' < scripts/install-on-server.sh <branch> <name>
     ```
     The plugin is installed from `/home/bb/bb-plugins-review/<branch>` on the server (`/` in the branch name becomes `_`).
   - Confirm that the script prints `resolved: path:/home/bb/bb-plugins-review/<branch>/...`.
   - Open the changed UI in the bb browser panel (see the `bb-browser` skill), take a screenshot, and ask the user to review it. Tell them what to look at.
   - Do not merge before the user approves. For more changes, commit, push, and run the script again.
3. **After approval, update main and roll out.**
   - Merge the thread branch into `main` in the main checkout on the Mac
     (`~/bb-plugins`), then push `main` to the server and install from it:
     ```sh
     cd ~/bb-plugins
     git push hetzner main
     ssh hetzner-bb 'bash -s --' < scripts/install-on-server.sh main <name>
     ssh hetzner-bb 'bash -s --' < scripts/install-on-server.sh --remove <branch>
     ```
   - Confirm that the script prints `resolved: path:/home/bb/bb-plugins/bb-plugin-<name>`.

If the user rejects the change, install the plugin again from `main` and remove the
review worktree (the last two commands of step 3, without the merge and the push).

Notes:
- `git push hetzner main` fails while the server checkout has local changes.
  Inspect them with `ssh hetzner-bb 'git -C ~/bb-plugins status'`; do not discard
  them without checking.
- A thread that runs on the `hetzner` machine itself runs the same script
  directly: `bash scripts/install-on-server.sh <ref> <name>`, after it pushed the
  branch to `~/bb-plugins` (`git push ~/bb-plugins HEAD:<branch>`).
