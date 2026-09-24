# bb-plugin-gpu-monitor

A BB sidebar page ("GPUs") that shows GPU hosts from your SSH config:

- Availability of each host (SSH reachable or not).
- Slurm clusters: your running jobs (end ETA, nodes, per-GPU utilization and
  memory on each node) and pending jobs (start ETA, node count, planned time).
- Plain machines: per-GPU utilization and memory.

Mark a host for monitoring with a `# gpu-monitor` line in its `Host` block of
`~/.ssh/config`. Delete the line to stop monitoring it.

The server polls every host on an interval (default 120 s) with `collect.sh`
over `ssh <alias> bash -s`. No agent runs, so polling uses no tokens.
Agents can read the cached result with `bb gpu-monitor status`.

SSH connections are multiplexed per alias and kept for at least 30 min, so a
normal poll opens no new connections. Aliases that share a `HostName` are
polled one after another. A `PerSourcePenalties` refusal from ZIH sshd pauses
that server for 10 min; other failures back off exponentially. See
`skills/gpu-monitor/SKILL.md`.
