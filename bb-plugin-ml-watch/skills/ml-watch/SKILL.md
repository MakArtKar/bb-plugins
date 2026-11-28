---
name: ml-watch
description: Register every ML training run you launch (Slurm job, remote or local process, wandb run) with `bb ml-watch add`; ML Watch then monitors it without an agent and messages your thread when it crashes, finishes, stalls or slows down. Use right after starting any training or evaluation run, when the user asks to monitor or watch a run («поставь мониторинг», «следи за раном», "check every N minutes") instead of creating an automation or a sleep loop, and when the user asks how their runs are doing (`bb ml-watch list/show`).
---

# ML Watch

ML Watch shows every registered run on the "ML runs" page and checks it with
scripts (wandb API every 2 min; one SSH probe per host every 5 min, only for
what wandb cannot answer), so monitoring costs no tokens. It is silent while
nothing happens. When a run crashes, finishes, stalls, slows down, or will not
fit its Slurm time limit, it sends one message to the thread that registered
the run and one to Telegram.

## Rules

1. Register every run right after its launch command returns: `bb ml-watch add`.
2. Always pass `--on-finish "<next step>"`: the next pipeline step you agreed
   with the user (evaluation, benchmark matrix, results table against the
   baselines). The finish message brings this text to your thread, and you
   continue the pipeline without waiting for the user.
3. Do not create an automation, a sleep loop or a polling command for a
   registered run, and do not poll it over ssh or wandb. End your turn; the
   event message starts the next one. If the user asks for monitoring "every N
   minutes", register the run and tell them that ML Watch reports the events.

```bash
# Slurm batch job (login-node alias from ~/.ssh/config):
bb ml-watch add --name ldlm-owt128-baseline --host dresden-alpha --job 1234567 \
  --log /data/horse/ws/<ws>/projects/<repo>/.logs/<run-id>.log \
  --cmd "python train.py task=joint ..." \
  --charts "train/loss+val/loss,val/accuracy" \
  --on-finish "Run the benchmark matrix on the last checkpoint and write the results table against the baselines." \
  --on-crash "Read the log, fix the cause, resume from the last checkpoint."

# Run inside a holder allocation (srun step, tmux, ssh): the holder job id
# plus the training pid on the node:
bb ml-watch add --name sweep-lr3e-4 --host dresden-capella --job 1234567 --pid 81234 --log <log> --on-finish "..."

# Plain GPU machine, or this computer (--host local):
bb ml-watch add --name smoke --host ya_gpu --pid 4242 --log /home/me/run.log --on-finish "..."
```

Give as many of `--job`, `--pid`, `--log`, `--wandb` as you know; each one
adds a health signal. The command prints the run id. Registering the same
Slurm job or wandb run again updates the existing entry.

- `--host`: an SSH alias (the login node for Slurm) or `local`. Required with
  `--job`, `--pid` and `--log`.
- `--wandb`: the run URL or `<entity>/<project>/<run-id>`. Leave it out when
  the log prints the wandb URL; the monitor picks it up.
- `--charts`: comma separates charts, `+` overlays keys. Always pass the
  train/val loss pair and the primary metric, e.g. `"train/loss+val/loss,val/bleu"`.
- `--total-steps N`: total training steps, for percent, ETA and the time-limit
  event. Default: the wandb config, then the command (`max_steps=`,
  `--max-steps`, `training_iters=`, ...). Pass it when the total is only in a
  config file.
- `--step-key <key>`: the wandb history key of the training step. Default:
  `trainer/global_step` (Lightning), `global_step`, `train/global_step`,
  `trainer/step`, `train/step`, `step`, then `_step`.
- `--on-finish "<text>"`, `--on-crash "<text>"`: what you must do when the run
  finishes or crashes; at most 2000 characters, an empty string clears it.
- `--thread <thr_id>`: the thread that gets the event messages. Default: your
  thread. `--no-thread-notify`: no thread messages for this run, and no
  `stalled` in Telegram. Use it for a script that waits in silence (for a
  checkpoint, for another run); its crash still goes to Telegram.
- `--link label=https://...`: another link (repeatable).

For runs that are not a whole Slurm job (tmux, nohup, srun steps in a holder,
plain machines), write the exit code to the log, so the monitor can tell
"finished" from "crashed" without wandb:

```bash
python train.py ... >>"$LOG" 2>&1; echo "MLWATCH_EXIT=$?" >>"$LOG"
```

## Event messages

A message that starts with `[ml-watch]` comes from the monitor, not from the
user. Line 1 is the event. Line 2 is what to do: your `--on-finish` or
`--on-crash` text, else a default.

```
[ml-watch] sweep-lr3e-4 (a1b2c3): crashed — exit code 1: RuntimeError: CUDA out of memory; step 40000/100000 (40%); node c12; dresden-capella job 1234567.
Read the log, fix the cause, resume from the last checkpoint.
```

| Event | Sent when | Telegram |
|---|---|---|
| `crashed` | the status becomes `crashed` | yes, unless you set it by hand |
| `finished` | the status becomes `finished` | only with `notifyFinished` |
| `stalled` | no wandb heartbeat for 30 min, or, without wandb, no log write for 30 min after the monitor saw the log grow at two checks of this attempt (a script that wrote one line and waits is not stalled); again every 2 h while it lasts, three notices at most | yes, unless the run has `--no-thread-notify` |
| `slow` | for 30 min the step rate is 1.5x below the run's own typical rate (wandb runs only). A validation phase of about 30 min or more also looks like this | yes |
| `will hit the time limit` | the ETA at this attempt's own step rate, measured for 30 min, is longer than the Slurm time left | yes |

Each event is sent once per attempt. `--status fixed` reopens an ended run, so
its next end is announced again; a new `--pid`, `--log`, `--job` or `--wandb`
also resets `stalled`, `slow` and the time limit. No message is sent for an
archived run or to an archived thread. When you set `crashed` or `finished` by
hand, nothing goes to Telegram and your own thread gets no message; the owning
thread gets one when another thread set it. So when you stop a run on purpose,
mark it: `bb ml-watch update <id> --status crashed --reason "stopped: ..."`, or
archive it.

## Statuses

`preparing` (queued, or no wandb metrics yet), `running`, `finished` (wandb
finished, Slurm COMPLETED, or `MLWATCH_EXIT=0`), `crashed` (wandb
crashed/failed/killed, Slurm FAILED/TIMEOUT/OOM/CANCELLED/NODE_FAIL, a non-zero
`MLWATCH_EXIT`, or the process vanished with an error in the log; the reason
includes the last error line), and `fixed`: set by hand after you fixed a
crash and the run continued. `fixed` is watched like `running`.

After you fix and continue a crashed run, update the same entry; do not
register a new one:

```bash
bb ml-watch update <id> --pid <new-pid> [--log <new-log>] [--job <new-job>] [--wandb <new-run>] \
  --status fixed --reason "OOM: halved batch, resumed from step 40000"
```

Old SSH and wandb results are dropped and the run is checked at once. In the
same log file, exit markers and errors from before the update are ignored.

All attempts of a run write to one wandb run, and wandb shows the end of the
last attempt until the next one connects. A new `--pid`, `--job`, `--log` or
`--wandb` starts a new attempt: a wandb end with an older heartbeat is ignored,
and so is a wandb end while the process is seen alive after it. When you move
or restart a run, update its entry first, then stop the old process.

## Other commands

- `bb ml-watch list [--all] [--json]`: all runs with status and reason (cached, no SSH).
- `bb ml-watch show <id> [--json]`: one run: progress (percent, step/total,
  ETA, Slurm time left), links, GPUs, log tail, errors, warnings that are not
  events (all GPUs idle), and the events sent.
- `bb ml-watch check [<id>...]`: check now (explicit ids also when archived or
  ended). Use it after a change, not in a loop.
- `bb ml-watch update <id> --wandb <url> | --on-finish "..." | --status crashed --reason "..."`:
  add or change fields, or set the status by hand.
- `bb ml-watch archive <id>` / `unarchive <id>` / `remove <id>`: hide, show
  again, or delete a run.
- `bb ml-watch test-notify --dry-run [--run <id>] [--event crashed|finished|stalled|slow|limit] [--thread <thr_id>]`:
  print the thread message and the Telegram text; nothing is sent.
  `test-notify --thread <thr_id>` sends a test line to a thread;
  `test-notify` alone sends a test Telegram message.

## Settings

`bb plugin config ml-watch set <key> <value>`: `notifyThread` (true),
`notifyFinished` (false: finished runs go to the thread, not to Telegram),
`stallMinutes` (30), `slowFactor` (1.5), `slowMinutes` (30; set it above the
longest validation phase), `pollSeconds` (120), `sshPollSeconds` (300),
`nodeGpuProbe` (true), `telegramHelper`, `wandbApiUrl`, `wandbAppUrl`,
`wandbApiKey` (default: `WANDB_API_KEY`, then `~/.netrc`).
