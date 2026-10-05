# bb-plugin-ml-watch

A BB sidebar page ("ML runs") that shows the ML runs agents launch, and a
script-only health monitor for them.

- Agents register runs with `bb ml-watch add` (see `skills/ml-watch/SKILL.md`).
- Per run: name, status (preparing / running / finished / crashed) with reason,
  wandb and other links, host / Slurm job / node, the command, GPUs with
  utilization and memory, and the main metric charts (train/val loss and the
  primary metrics), drawn from wandb history.
- wandb.ai does not allow framing, so charts are drawn natively from the wandb
  API; the run page links to the full wandb run.
- Health: wandb API (HTTPS) for wandb runs; `probe.sh` over SSH for Slurm
  state, processes, and logs (`MLWATCH_EXIT=<code>`, wandb URL, last error
  line). SSH follows GPU Monitor's ZIH-safe policy and shares its masters.
- On a crash, one Telegram message through
  `$AGENTS_HOME/clis/send-telegram` (telegram-notification skill format).

Development: `npm install`, `npx vitest run`, `bb plugin build`, `bb plugin install .`.
