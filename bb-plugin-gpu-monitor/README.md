# bb-plugin-gpu-monitor

A BB sidebar page ("GPUs") that shows GPU hosts from your SSH config:

- Availability of each host (SSH reachable or not).
- Slurm clusters: your running jobs (end ETA, nodes, per-GPU utilization and
  memory on each node) and pending jobs (start ETA, node count, planned time).
- For each running job: the sbatch script and submit directory, and every
  command running on its nodes (batch script, srun steps, ssh/tmux sessions)
  with working directory, age and GPU memory (`procs.py`).
- Plain machines: per-GPU utilization and memory.

When a pending job starts, the plugin sends a Telegram message with the job,
its nodes and GPUs, start and end time and script (setting `notifyJobStarts`;
`bb gpu-monitor notify-test` sends a sample).

Mark a host for monitoring with a `# gpu-monitor` line in its `Host` block of
`~/.ssh/config`. Delete the line to stop monitoring it.

Data updates when you press Refresh, for all hosts or with the button on one
host card (or run `bb gpu-monitor refresh [<alias>...]`), and every 5 min
while the GPUs page is open and visible ("Auto-refresh", setting
`autoRefreshMinutes`). With the page closed, a background poll runs every
10 min (`backgroundMinutes`; optional `backgroundOnlyOnAC`) only while the
Mac is fully awake and online. A breaker per login server turns background
polling off after a penalty refusal or two failed polls in a row, until you
press Refresh. Each refresh runs `collect.sh` over
`ssh <alias> bash -s`. No agent runs, so polling uses no tokens. The last
snapshot is kept across plugin reloads.
Agents can read the cached result with `bb gpu-monitor status`.

SSH connections are multiplexed per alias and per compute node and kept for
30 min after use, so refreshes within that time open no new connections. Aliases that share a `HostName` are
polled one after another. A `PerSourcePenalties` refusal from ZIH sshd pauses
that server for 10 min; other failures back off exponentially. See
`skills/gpu-monitor/SKILL.md`.

## Node board

The "Nodes" view of the page and `bb gpu-monitor nodes` show one list of the
nodes held by running jobs of every monitored account, built from the same
polls (no extra SSH connections):

- GPUs seen and allocated, per-GPU utilization and memory, and the GPU
  processes of every user with their owner.
- `health`: `ok`, `degraded` (fewer GPUs visible than allocated, nvidia-smi
  error text or error values, or no answer from nvidia-smi within 20 s on
  the node), `unknown` (the node was not read).
- `busy`: `idle`, `ours` (GPU processes of the account that holds the node,
  or, with idle GPUs, a process of that account that does work without them
  yet: `no GPU use yet: <command>`, for example a dispatcher that waits for
  the GPUs, a pipeline between two stages, a test before a training; the
  batch script, `sleep`, `tail`, shells at a prompt, tmux and screen do not
  count), `foreign` (other users, or GPU load or more than 2.5 GB of GPU memory
  without a visible process), `unknown` (no process list; always so on plain
  machines, where processes are not read).
- The holder job, when it ends (`holderEndsAt`), and a flag when that is
  within `holderWarnHours` (6). A job whose whole time limit is that short
  (an eval or bench job) never gets the flag: its end is planned.
- `free`: data younger than about two background intervals, health `ok`,
  idle in two polls at least `idleConfirmMinutes` (4) apart, not reserved.

Agents take nodes through the plugin instead of asking the cluster:

| Command | What it does |
|---|---|
| `bb gpu-monitor nodes [--free] [--kind a100\|h100] [--json]` | Print the board. |
| `bb gpu-monitor reserve <node> [--thread <thr_id>] [--note "..."] [--hours N]` | Reserve a node for a thread (default: the calling thread, 12 h). Exit code 1 with the holder and the start time when another thread holds it. |
| `bb gpu-monitor release <node> [--force]` | Give the node back. |
| `bb gpu-monitor reservations [--json]` | List reservations. |
| `bb gpu-monitor wait --gpus N [--kind ...] [--hosts alias,alias] [--min-hours N] [--note "..."] [--thread <thr_id>]` | Queue for a node. |
| `bb gpu-monitor queue [--json]`, `bb gpu-monitor unwait <id>` | List the queue, leave it. |

A reservation ends after its hours. Past that it is kept while the node still
runs GPU processes of the holder account (the node cannot tell threads
apart), and while the node cannot be read; the first poll that reads the
node without such processes, or finds that no job holds it any more, drops
it. After every poll the plugin gives each free node to the first waiting
thread it fits: it reserves the node for 30 min, sends that thread one
message
(`[gpu-monitor] <node> (...) is free and reserved for you for 30 min. <note>`)
and removes the entry. A message that cannot be delivered is tried again
after 5 min, three times in all.

## Alerts

With the setting `alerts` on, the plugin sends one Telegram message per event
through `~/.agents/clis/send-telegram`, at most one per `alertCooldownHours`
(6) for the same node, job or host:

- a node of a holder job became degraded (the thread that reserved it gets a
  message too; nothing is cancelled);
- a holder job ends within `holderWarnHours` while processes run on its
  nodes (not for a job whose whole time limit is that short);
- a host stayed unreachable for `downAlertMinutes` (20), and once more when
  it answers again. Hosts that are already down when alerts first run are
  taken as known.

## Development

```sh
npm install
npx vitest run       # unit tests; ssh, Telegram and the bb SDK are faked
bb plugin build .
```

The node board logic is in `src/` (`board.ts`, `reservations.ts`, `queue.ts`,
`alerts.ts`, `noderead.ts`); `server.ts` polls, stores and wires it.
