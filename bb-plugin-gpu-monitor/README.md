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
