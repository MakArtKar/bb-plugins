---
name: ml-watch
description: Register every ML training run you launch (Slurm job, remote or local process, wandb run) on the ML Watch dashboard with `bb ml-watch add`, and read run health (preparing, running, finished, crashed) with `bb ml-watch list/show`. Use right after starting any training or evaluation run, and when the user asks how their runs are doing.
---

# ML Watch

The ML Watch plugin shows every registered run on the "ML runs" page: status,
wandb link, GPUs with utilization and memory, the command, and train/val loss
and primary-metric charts. A script-only monitor checks the runs; a crash
sends one Telegram message. You spend no tokens on monitoring after you
register the run.

## Rule: register every run you launch

Right after the launch command returns, run `bb ml-watch add` once. Give as
many of `--job`, `--pid`, `--log`, `--wandb` as you know; each one adds a
health signal.

```bash
# Slurm batch job (login-node alias from ~/.ssh/config):
bb ml-watch add --name ldlm-owt128-baseline --host dresden-alpha --job 1234567 \
  --log /data/horse/ws/<ws>/projects/<repo>/.logs/<run-id>.log \
  --cmd "python train.py task=joint ..." \
  --charts "train/loss+val/loss,val/accuracy"

# Run inside a holder allocation (srun step, tmux, ssh): the holder job id
# plus the training pid on the node:
bb ml-watch add --name sweep-lr3e-4 --host dresden-capella --job 1234567 --pid 81234 --log <log>

# Plain GPU machine, or this computer (--host local):
bb ml-watch add --name smoke --host ya_gpu --pid 4242 --log /home/me/run.log
```

- `--host` is an SSH alias (the login node for Slurm) or `local`. It is
  required with `--job`, `--pid` and `--log`.
- `--wandb` takes the run URL or `<entity>/<project>/<run-id>`. You can leave
  it out when the log prints the wandb URL ("View run at https://wandb.ai/...");
  the monitor picks it up.
- `--charts`: comma separates charts, `+` overlays keys in one chart. Always
  pass the train/val loss pair and the primary metric, e.g.
  `"train/loss+val/loss,val/bleu"`. Without it, the dashboard charts the loss
  keys it finds, pairing train and val variants.
- `--total-steps N` sets the total training steps for the progress bar (%
  and ETA). Without it the monitor looks in the wandb config and then in the
  command (`max_steps=`, `--max-steps`, `training_iters=`, `max_iters=`, ...).
  Pass it when the total is only in a config file.
- The training step (progress, ETA, chart x axis) is read from the first
  wandb history key found in: `trainer/global_step` (PyTorch Lightning),
  `global_step`, `train/global_step`, `trainer/step`, `train/step`, `step`,
  then wandb's `_step`. Lightning calls `wandb.log` without a step, so its
  `_step` counts log calls, not training steps. Override with
  `--step-key <key>` when the run logs its step under another name.
- `--link label=https://...` adds other links (repeatable).
- The command prints the run id. Registering the same Slurm job or wandb run
  again updates the existing entry.

### Make the end of the run visible

For runs that are not a whole Slurm job (tmux, nohup, srun steps in a holder,
plain machines), write the exit code to the log so the monitor can tell
"finished" from "crashed" without wandb:

```bash
python train.py ... >>"$LOG" 2>&1; echo "MLWATCH_EXIT=$?" >>"$LOG"
```

## Statuses

- `preparing` — queued in Slurm, or started but wandb has no metrics yet.
- `running` — training produces metrics (or the job/process is alive when
  there is no wandb).
- `finished` — wandb finished, Slurm COMPLETED, or `MLWATCH_EXIT=0`.
- `crashed` — wandb crashed/failed/killed, Slurm FAILED/TIMEOUT/OOM/CANCELLED/
  NODE_FAIL, a non-zero `MLWATCH_EXIT`, or the process vanished with an error
  in the log. The reason includes the last error line of the log.
- `fixed` — set by hand after a crash was fixed and the run continued. The
  monitor watches it like `running` and keeps `fixed` while it is alive; a
  new crash turns it `crashed` again and notifies again, the end turns it
  `finished`.

### After you fix and continue a crashed run

Update the same entry; do not register a new one:

```bash
bb ml-watch update <id> --pid <new-pid> [--log <new-log>] [--job <new-job>] [--wandb <new-run>] \
  --status fixed --reason "OOM: halved batch, resumed from step 40000"
```

- A new `--pid`, `--log`, `--job` or `--wandb`, and any `--status`, drop the
  old SSH/wandb results and re-check at once, so the old crash cannot come back.
- In the same log file, exit markers and errors written before the update are
  ignored.
- A wandb run that still says `crashed` with a heartbeat from before the fix is
  ignored until it heartbeats again (a resumed wandb run does).

Warnings (no status change): no wandb heartbeat or log write for 30 min, all
GPUs idle, ETA longer than the Slurm time left.

`bb ml-watch show <id>` prints progress: percent, step/total, elapsed time,
ETA at the current step rate (from wandb `_runtime`), and the Slurm time left.

## Other commands

- `bb ml-watch list [--all] [--json]` — all runs with status and reason (cached, no SSH).
- `bb ml-watch show <id> [--json]` — one run: links, command, GPUs, log tail, errors.
- `bb ml-watch check [<id>...]` — check now instead of waiting for the next poll.
  Explicit ids are checked even when archived or ended.
- `bb ml-watch update <id> --wandb <url> | --charts ... | --status crashed --reason "..."` —
  add fields later or set the status by hand (a hand-set crash also notifies).
- `bb ml-watch archive <id>` / `unarchive <id>` / `remove <id>` — hide, show
  again, or delete a run. On the dashboard, "Show archived" lists archived
  runs with an Unarchive button.
- `bb ml-watch test-notify` — send a test Telegram message.

## How the monitor checks (why it is cheap)

- wandb runs: one HTTPS request per run every 2 min (state, heartbeat, node,
  GPUs from wandb system metrics, metric history). No SSH.
- SSH (`probe.sh`, one multiplexed connection per host, every 5 min) only for
  what wandb cannot answer: queued Slurm jobs, runs without wandb, and the log
  error of a crash. It shares GPU Monitor's SSH masters and its ZIH policy: no
  connection while the Mac sleeps or is offline, a penalty refusal pauses the
  server for 10 min, other failures back off.
- Do not poll runs yourself with ssh or wandb; read `bb ml-watch show`.

## Settings

`bb plugin config ml-watch set <key> <value>`: `pollSeconds` (120),
`sshPollSeconds` (300), `stallMinutes` (30), `nodeGpuProbe` (true),
`notifyFinished` (false), `telegramHelper` (default
`$AGENTS_HOME/clis/send-telegram/send_telegram/cli.py`), `wandbApiUrl`,
`wandbAppUrl`, `wandbApiKey` (default: `WANDB_API_KEY`, then `~/.netrc`).
