# bb-plugins

My plugins for [bb](https://getbb.app). Each directory is one plugin.

| Plugin | What it does |
|---|---|
| [bb-plugin-file-tree](bb-plugin-file-tree) | Adds Files (workspace file tree) and Changes (git diffs of the workspace and its submodules, including the latest agent turn) tabs to the right panel. |
| [bb-plugin-ipynb](bb-plugin-ipynb) | Opens `.ipynb` files as rendered notebooks: markdown, highlighted code, and saved outputs. |
| [bb-plugin-gpu-monitor](bb-plugin-gpu-monitor) | Monitors GPU hosts and Slurm clusters listed in your SSH config. |
| [bb-plugin-ml-watch](bb-plugin-ml-watch) | Dashboard and script-only health monitor for ML runs (wandb, Slurm, SSH hosts) with Telegram crash alerts. |
| [bb-plugin-thread-groups](bb-plugin-thread-groups) | Fork of the sidebar thread list with group tiles (ML research, documents, daily, ...) that filter projects and threads. |

## Install

`~/bb-plugins` is a symlink to this repository. Each plugin is installed from
its local path:

```sh
ln -s ~/work/projects/bb-plugins ~/bb-plugins
cd ~/bb-plugins/bb-plugin-<name>
npm install
bb plugin build .
bb plugin install ~/bb-plugins/bb-plugin-<name> --yes
```

`node_modules/` and `dist/` are not committed. Run `npm install` and
`bb plugin build` after a fresh clone.

`bb-plugin-thread-groups` is a copy of bb's bundled thread list; its
`scripts/sync-upstream.sh` pulls upstream changes from
[get-bb/bb](https://github.com/get-bb/bb) when bb updates.
