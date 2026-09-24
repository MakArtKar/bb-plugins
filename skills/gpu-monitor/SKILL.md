---
name: gpu-monitor
description: Read GPU host and Slurm job status collected by the GPU Monitor plugin (availability, job ETAs, per-GPU utilization). Use when the user asks about GPU usage, running or pending cluster jobs, or whether a GPU machine is up; also for adding or removing monitored hosts.
---

# GPU Monitor

The plugin polls every monitored host over SSH in the background. Read the
cached result; do not SSH to hosts yourself for this information.

## Commands

- `bb gpu-monitor status` — latest snapshot as compact text (cheap, no SSH).
- `bb gpu-monitor refresh` — poll all hosts now (takes a few seconds), then print.
- `bb gpu-monitor hosts` — list monitored SSH aliases.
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

- keeps one multiplexed master per alias (`ControlPersist` ≥ 30 min, longer
  than any poll cycle), so normal polling opens no new connections;
- polls aliases with the same `HostName` one after another;
- never retries a failed connection in the same cycle;
- on a penalty refusal, pauses that `HostName` for 10 min for all aliases
  and shows the last known data marked "paused";
- after a failure with no data, backs off exponentially (at least one
  skipped cycle, at most 30 min).

Do not probe a paused login node yourself with ssh or a bare TCP connect:
each dropped attempt adds penalty time and extends the block.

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

`bb plugin config gpu-monitor set mountPaths /data/horse,/data/cat,/data/quokka`
— filesystems to check.

`bb plugin config gpu-monitor set intervalSeconds 120` — poll interval (min 30).
`bb plugin config gpu-monitor set sshConfigPath ~/.ssh/config` — config to scan.
