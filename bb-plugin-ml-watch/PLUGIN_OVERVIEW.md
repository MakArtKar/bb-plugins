Watch every ML training run your agents launch on one page. The thread that launched a run, and Telegram, hear about it only when something happens.

## What you get

- An **ML runs** page in the left sidebar: status, wandb link, GPUs, command,
  and loss / metric charts for each run.
- A `bb ml-watch` command that agents use to register runs right after launch.
- A monitor that runs scripts, not agents: wandb API calls and one SSH probe
  per host, so it costs no tokens.
- One message to the owning thread and one to Telegram when a run crashes,
  finishes, stalls, slows down, or will not fit its Slurm time limit. The
  message carries the next step the agent registered (`--on-finish`), so the
  pipeline continues without you.

## How it works

Runs live in this plugin's storage on the BB server. wandb data comes from the
wandb API with your local key (`~/.netrc`). Slurm jobs, processes, and log
files are read over your existing SSH config.
