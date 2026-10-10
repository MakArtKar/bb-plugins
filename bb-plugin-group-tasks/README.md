# bb-plugin-group-tasks

bb's Tasks tracker as a standalone plugin with its own id (`group-tasks`), so
it can change without waiting for bb releases.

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

The fork has its own plugin id (`group-tasks`) and its own database. It does
not see data from the built-in plugin.

## Fork

This is a copy of bb's bundled `tasks` plugin at tag `desktop-v0.45.0` (MIT,
see `LICENSE`), made with the procedure in bb's `docs/forkable-plugins.md`:
the component registry items under `components/ui/`, `components/ui/hooks/`,
`hooks/`, and `lib/` are vendored, and `@/*` maps to `./*`.

Changes to the upstream files:

- `shared/plugin-id.ts` holds the plugin id. `shared/attachments.ts` and
  `views/detail/attachments.tsx` use it in attachment URLs.
  `cli/cli.test.ts` and `views/manage/manage.test.tsx` expect these URLs.
- `package.json` and `tsconfig.json` are rewritten for a standalone package.
  This README replaces the upstream one.

To take a newer bb release, apply the upstream changes of `plugins/tasks`
between two tags, then update the tag above:

```sh
scripts/sync-upstream.sh desktop-v0.45.0 desktop-v<new> --dry-run
scripts/sync-upstream.sh desktop-v0.45.0 desktop-v<new>
```

Hunks that do not apply stay as `*.rej` files. The hunks for `README.md`,
`package.json`, and `tsconfig.json` are expected to fail. The script does not
update the vendored registry items.

Development: `npm install --legacy-peer-deps`, `npx tsc --noEmit`,
`npx vitest run`, `bb plugin build .`, `bb plugin reload group-tasks`.
