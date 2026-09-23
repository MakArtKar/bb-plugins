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
