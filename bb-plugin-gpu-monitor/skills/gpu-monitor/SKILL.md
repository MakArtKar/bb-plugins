---
name: gpu-monitor
description: Read GPU host and Slurm job status collected by the GPU Monitor plugin (availability, job ETAs, per-GPU utilization). Use when the user asks about GPU usage, running or pending cluster jobs, or whether a GPU machine is up; also for adding or removing monitored hosts.
---

# GPU Monitor

The plugin polls the monitored hosts over SSH only on request: the Refresh
button on the GPUs page (all hosts), the refresh button on one host card,
`bb gpu-monitor refresh [<alias>...]`, the page's "Auto-refresh every N min"
option (only while the page is open and visible), and background polling
every `backgroundMinutes` (default 10) with the page closed.

Background polling has a breaker per login server: a penalty refusal, or two
failed background polls in a row, turns background polling off for that
server until the user presses Refresh (all hosts or that host's card). The
dashboard and `bb gpu-monitor status` show "background off: <reason>". Do
not press Refresh for the user to re-arm it; tell them the reason instead. Read the cached result first; do not SSH to hosts yourself for this
information, and refresh only when the user wants current data.

## Commands

- `bb gpu-monitor status` — last snapshot as compact text, with its time (no SSH).
- `bb gpu-monitor refresh` — poll all hosts now (takes a few seconds), then print.
  Paused servers and accounts are skipped until their retry time.
- `bb gpu-monitor refresh <alias>...` — poll only these aliases. Prefer this
  when the user asks about one cluster or account.
- `bb gpu-monitor hosts` — list monitored SSH aliases.
- `bb gpu-monitor background-run` — run one background cycle now, with the
  same checks and breakers as the timer (for debugging).
- `bb gpu-monitor resume [<HostName>...]` — lift paused servers before their
  retry time. Use it only after the cause is gone (see below).
- Add `--json` for the full structured snapshot.

## Add or remove a host

Monitored hosts are the `Host` blocks in `~/.ssh/config` that contain a
`# gpu-monitor` comment line:

```
Host my-gpu-box
  HostName 10.0.0.5
  User me
  # gpu-monitor
```

To remove a host, delete the comment line. The next poll picks up the change.
The host type is detected automatically: `squeue` present → Slurm cluster
(your jobs via `squeue --me`; GPU use via `ssh` to each node of a running
job, jumping through the login alias with the same user and key, so
pam_slurm_adopt puts the session in the job's extern step and it sees every
job GPU), otherwise `nvidia-smi` on the machine itself. SSH must work
non-interactively (`BatchMode=yes`, key auth).

Do not use `srun --overlap ... nvidia-smi` to read job GPUs on ZIH clusters:
the overlap step gets one GPU fewer (7 of 8).

## Connection policy (ZIH sshd penalties)

ZIH login nodes run OpenSSH 9.9 with `PerSourcePenalties`: connections
dropped before login add penalty time per source address, and at 15 s the
address is refused for up to 10 min (`kex_exchange_identification: banner
line 0: Not allowed at this time`). With `ProxyJump hetzner`, every alias
reaches ZIH from the same address. The plugin therefore:

- polls only on request, never unattended;
- keeps one multiplexed master per alias, and one per compute node and
  account, each for 30 min after use, so repeated refreshes (manual or
  auto) open no new connections;
- connects only when the Mac is fully awake (not DarkWake, lid not closing
  into sleep) and online, and holds `caffeinate -i` while ssh runs;
- polls aliases with the same `HostName` one after another;
- never retries a failed connection in the same cycle;
- on a penalty refusal, pauses that `HostName` for 10 min for all aliases
  and shows the last known data marked "paused";
- after a failure with no data, backs off exponentially (4 min up to 30 min);
- when a login hangs after the key offer (the account's home or
  authorized_keys is unreadable at ZIH), pauses only that alias: 30 min,
  doubling up to 4 h. Other accounts on the same server keep working.
- when a login on a compute node hangs the same way (typically a hung
  `/home` on that node), skips that node for 30 min, doubling up to 4 h. Its
  abandoned logins would be charged to the login node's address, which all
  ZIH users on that login node share.

Do not probe a paused login node yourself with ssh or a bare TCP connect:
each dropped attempt adds penalty time and extends the block.

## Job start notifications

When a poll (background, page timer or manual) sees that a job which was
PENDING at the last clean poll of that alias now holds nodes, or that a new
job is already running, the plugin sends one Telegram message per alias via
`~/.agents/clis/send-telegram` (job name and id, partition, nodes and GPUs,
start and end time, script). Each job is announced once. The first poll of
an alias only records the baseline, and a poll whose `squeue` failed changes
nothing, so neither announces jobs. `bb gpu-monitor notify-test` sends one sample
message marked TEST. Turn it off with
`bb plugin config gpu-monitor set notifyJobStarts false`.

## What runs in a job

For every running job the status shows:

- `script:` the sbatch script path and the directory it was submitted from
  (`squeue %o %Z`); interactive allocations have no script.
- The process trees on each node, per Slurm step: `batch` (the sbatch
  script, often only `sleep` in a holder job), numbered `srun` steps, and
  `extern` (anything started over ssh or in tmux on the node). Each line has
  the full command, its working directory (`in ...`, when it differs from the
  parent's), age, and the GPU memory of the whole subtree. Identical sibling
  processes are merged (`8x`).

To find the real run behind a holder job, look for the tree with GPU memory,
not the batch script.

## Workspace mounts

For the login node and every node of a running job, the plugin checks the
workspace filesystems (`/data/horse`, `/data/cat`, `/data/quokka` by default).
A path counts as mounted when it is a mount point or its top-level symlinks
point into one (Alpha: `/data/quokka/ws-db -> /mnt/quokka/...`). `statfs`
runs with a 5 s limit, so a hung Lustre mount shows as `hang`. A filesystem
that the login node also lacks is not offered on that cluster (cat: Capella
only; quokka: Alpha only) and is not reported. The status line
`workspaces: MISSING <node>: <fs>` lists real problems.

## Settings

`bb plugin config gpu-monitor set backgroundMinutes 10` — background interval
(minimum 5; 0 turns background polling off).
`bb plugin config gpu-monitor set backgroundOnlyOnAC true` — skip background
polling on battery.
`bb plugin config gpu-monitor set autoRefreshMinutes 5` — page auto-refresh
interval (minimum 2; 0 removes the option).
`bb plugin config gpu-monitor set mountPaths /data/horse,/data/cat,/data/quokka`
— filesystems to check.

`bb plugin config gpu-monitor set sshConfigPath ~/.ssh/config` — config to scan.
