# bb-plugin-ml-watch

A BB sidebar page ("ML runs") that shows the ML runs agents launch, and a
script-only monitor that tells the owning thread and Telegram when a run
crashes, finishes, stalls or slows down.

- Agents register runs with `bb ml-watch add` (see `skills/ml-watch/SKILL.md`).
- Per run: name, status (preparing / running / fixed / finished / crashed)
  with reason, wandb and other links, host / Slurm job / node, the command,
  GPUs with utilization and memory, and the main metric charts (train/val loss
  and the primary metrics), drawn from wandb history.
- wandb.ai does not allow framing, so charts are drawn natively from the wandb
  API; the run page links to the full wandb run.
- Health: wandb API (HTTPS) for wandb runs; `probe.sh` over SSH for Slurm
  state, processes, and logs (`MLWATCH_EXIT=<code>`, wandb URL, last error
  line). SSH follows GPU Monitor's ZIH-safe policy and shares its masters.

## Run events

The monitor is silent while nothing happens. An event sends one message to the
bb thread that owns the run (the thread that registered it, or `--thread`) and
one Telegram message through `$AGENTS_HOME/clis/send-telegram`.

| Event | Sent when | Telegram |
|---|---|---|
| `crashed` | the status becomes `crashed` | unless it was set with `update --status` |
| `finished` | the status becomes `finished` | with the `notifyFinished` setting |
| `stalled` | a live run has no wandb heartbeat (or, without wandb, no log write) for `stallMinutes`; again every 2 h while it lasts, three notices at most. A log counts only after two checks of the attempt found it grown: a script that wrote one line and waits for a checkpoint or another run is quiet, not stalled | unless the run has `--no-thread-notify` |
| `slow` | the step rate stays `slowFactor` times below the run's own typical rate for `slowMinutes` | always |
| `limit` | the ETA at the attempt's own step rate (`attemptRate` in `src/progress.ts`), measured for 30 min, is longer than the Slurm time left | always |

The thread message is plain text: the event with the key facts, then the next
step. The next step is the run's `--on-finish` or `--on-crash` text, or a
default.

```
[ml-watch] sweep-lr3e-4 (a1b2c3): crashed — exit code 1: RuntimeError: CUDA out of memory; step 40000/100000 (40%); node c12; dresden-capella job 1234567.
Read `bb ml-watch show a1b2c3` and continue your plan.
```

Rules:

- Each event is sent once per attempt and recorded in the run (`events`;
  `bb ml-watch show <id>` prints them with the result per channel).
  `stalled`, `slow` and `limit` start over with a new pid, log, job or wandb
  run and with any `--status`. `crashed` and `finished` start over when the
  run leaves its end state (`--status fixed`).
- Nothing is sent for an archived run. The thread gets no message when it is
  archived, deleted or unknown, when the run has `--no-thread-notify`, when
  the `notifyThread` setting is off, or when the thread itself set the status
  with `update --status`. A status set with `update --status` never goes to
  Telegram: agents use it for runs they stopped on purpose.
- Attempts (`src/status.ts`). The attempts of a run (resumed after a crash,
  moved to another node) write to one wandb run, and wandb shows the end of the
  last attempt until the next one connects. Registration, a new pid, log, job
  or wandb run, and `update --status` start an attempt (`observeSince`). A
  wandb end state does not count when its last heartbeat is older than the
  attempt, or when the run's process was seen alive after that heartbeat
  (`observed.pidAt`). Slurm, the exit marker and the process still decide.
  A run seen only through wandb (no pid, job or log) keeps wandb's verdict.
- ETA (`src/progress.ts`). wandb's run time of a resumed run also counts the
  earlier attempts, so the ETA uses the steps of this attempt over its time
  (the pace readings, see `slow`) once there are 10 min of them; before that,
  all steps over wandb's run time. The `limit` event needs the attempt rate
  measured for 30 min.
- The message is sent with `bb.sdk.threads.send` in the `steer-if-active`
  mode: an idle thread starts a turn; a thread in a turn gets the message in
  that turn, at its next step. Behind the turn (`queue-if-active`), events
  waited up to 89 min and came in after the agent had already acted on the
  run. A thread that cannot take a message into its turn gets it queued.
- `stalled`, `slow` and `limit` need a reading taken in the same check. A
  wandb API or SSH host that does not answer never produces an event.
- `slow` (`src/pace.ts`): the typical rate is the average step rate since the
  first reading of the attempt; the recent rate is the average over the last
  third of `slowMinutes` (at least 10 min). The run is slow when the recent
  rate times `slowFactor` is below the typical rate at every reading for
  `slowMinutes`. There is no verdict with less than
  `slowMinutes` of history, with fewer than 10 readings, for a run that logs
  its step in less than half of the polls, for a run past its total steps,
  and for a run without wandb. A pause of about `slowMinutes` or more (a long
  validation phase) is reported as slow: set `slowMinutes` above it.

`bb ml-watch test-notify --dry-run [--run <id>] [--event <kind>] [--thread <thr_id>]`
prints both messages and sends nothing. `test-notify --thread <thr_id>` sends
a test line to a thread. `test-notify` alone sends a test Telegram message.

## Settings

`notifyThread` (true), `notifyFinished` (false), `stallMinutes` (30),
`slowFactor` (1.5), `slowMinutes` (30), `pollSeconds` (120), `sshPollSeconds`
(300), `nodeGpuProbe` (true), `telegramHelper`, `wandbApiUrl`, `wandbAppUrl`,
`wandbApiKey`.

## Storage

One row per run and per chart history in the plugin's SQLite database
(`src/store.ts`). The single KV value `runs` of the first version is moved
there on start and deleted; it had hit the 256 KB KV limit. Each stored run is
capped (`boundRun` in `src/model.ts`). A run that was moved while it was not
ended is marked `stale`: the old store had stopped saving, so the first end
found for such a run is recorded without a notification.

Development: `npm install`, `npx vitest run`, `bb plugin build`, `bb plugin install .`.
