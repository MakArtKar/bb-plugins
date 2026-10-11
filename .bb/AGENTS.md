# bb-plugins: development rule

The main bb loads each plugin from the main checkout (`~/bb-plugins/bb-plugin-<name>`).
Changes in a worktree are not visible there until the plugin is installed from the worktree.
For each change to a plugin, use this workflow:

1. **Make the change** in your worktree. Commit it on the thread branch.
2. **Show it for review in bb.**
   - Build and install the plugin from the worktree path:
     ```sh
     cd <worktree>/bb-plugin-<name>
     npm install
     bb plugin build .
     bb plugin install "$PWD" --yes
     ```
   - Confirm with `bb plugin source <id>` that `resolved:` is the worktree path.
   - Open the changed UI in the bb browser panel (see the `bb-browser` skill), take a screenshot, and ask the user to review it. Tell them what to look at.
   - Do not merge before the user approves. For more changes, rebuild and run `bb plugin reload <id>`, or use `bb plugin dev .`.
3. **After approval, update main and roll out.**
   - Merge the thread branch into `main` and update the main checkout.
   - Install the plugin again from the main checkout, so that bb does not depend on the worktree:
     ```sh
     cd ~/bb-plugins/bb-plugin-<name>
     npm install
     bb plugin build .
     bb plugin install ~/bb-plugins/bb-plugin-<name> --yes
     ```
   - Confirm with `bb plugin source <id>` that `resolved:` is the main checkout path.

If the user rejects the change, install the plugin again from the main checkout (step 3, without the merge).
