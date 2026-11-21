// Progress in steps and time: a pure function of the run and its observations.
import type { Pace, Progress, Run } from "./model";

/** Readings of an attempt needed before its own step rate gives the ETA. */
const ATTEMPT_RATE_MIN_SEC = 10 * 60;

/**
 * The step rate of the current attempt: steps from the first pace reading at
 * which the step moved to the latest one, over that time. A resumed run
 * continues one wandb run: wandb's run time also counts the earlier attempts
 * (a hung first attempt makes the average rate far too low), and until the
 * new attempt connects wandb shows the old attempt's last step. This rate
 * counts neither.
 */
export function attemptRate(pace: Pace | null, stepKey: string | null): { stepsPerSec: number; sec: number } | null {
  const last = pace?.recent[pace.recent.length - 1];
  const start = pace?.moving ?? null;
  if (!pace || !last || !start || pace.stepKey !== stepKey) return null;
  const sec = (last[0] - start[0]) / 1000;
  const steps = last[1] - start[1];
  return sec >= ATTEMPT_RATE_MIN_SEC && steps > 0 ? { stepsPerSec: steps / sec, sec } : null;
}

/** Config / CLI names that hold the total number of training steps. */
const TOTAL_NAMES = [
  "max_steps",
  "total_steps",
  "num_steps",
  "train_steps",
  "num_train_steps",
  "training_steps",
  "training_iters",
  "train_iters",
  "max_iters",
  "total_iters",
  "num_iters",
  "num_iterations",
  "max_iterations",
  "total_iterations",
];
const NAME = `(?:${TOTAL_NAMES.join("|")})`;

/** Total steps from a flattened wandb config (`{a: {b: {value: 1}}}` or plain). */
export function totalFromConfig(config: unknown): number | null {
  const found: number[] = [];
  const walk = (value: unknown, key: string) => {
    if (value === null || typeof value !== "object") {
      const n = typeof value === "string" ? Number(value) : value;
      if (typeof n === "number" && Number.isInteger(n) && n > 0 && new RegExp(`^${NAME}$`, "i").test(key)) found.push(n);
      return;
    }
    const record = value as Record<string, unknown>;
    // wandb wraps top-level entries as {value, desc}.
    if ("value" in record && Object.keys(record).every((k) => k === "value" || k === "desc")) return walk(record.value, key);
    for (const [k, v] of Object.entries(record)) if (!k.startsWith("_")) walk(v, k);
  };
  walk(config, "");
  return found.length > 0 ? Math.max(...found) : null;
}

/** Total steps from a command line: `training.training_iters=100000`, `--max_steps 5000`, `--max-steps=5000`. */
export function totalFromCommand(command: string | null): number | null {
  if (!command) return null;
  const pattern = new RegExp(`(?:^|[\\s.-])${NAME.replace(/_/g, "[_-]")}(?:=|\\s+)(\\d+)(?=\\s|$)`, "gi");
  const found = [...command.matchAll(pattern)].map((m) => Number(m[1]));
  return found.length > 0 ? Math.max(...found) : null;
}

/** Slurm duration `[D-]HH:MM:SS`, `MM:SS`, or `UNLIMITED` → seconds. */
export function slurmSeconds(value: string | null): number | null {
  if (!value || !/^\d/.test(value)) return null;
  const [days, rest] = value.includes("-") ? value.split("-") : ["0", value];
  const parts = rest!.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  const [h, m, s] = parts as [number, number, number];
  const total = Number(days) * 86400 + h * 3600 + m * 60 + s;
  return Number.isFinite(total) ? total : null;
}

export function computeProgress(run: Run, now: number): Progress {
  const o = run.observed;
  const wb = o.wandb;
  const step = wb?.lastStep ?? null;
  let totalSteps: number | null = null;
  let totalSource: Progress["totalSource"] = null;
  const fromCommand = totalFromCommand(run.command ?? wb?.command ?? null);
  if (run.totalSteps) [totalSteps, totalSource] = [run.totalSteps, "manual"];
  else if (wb?.configTotalSteps) [totalSteps, totalSource] = [wb.configTotalSteps, "config"];
  else if (fromCommand) [totalSteps, totalSource] = [fromCommand, "command"];

  const slurmElapsed = slurmSeconds(o.slurm?.elapsed ?? null);
  const slurmLimit = slurmSeconds(o.slurm?.timeLimit ?? null);
  // Slurm values are as of the last SSH probe; advance them to now.
  const sinceProbe = o.sshCheckedAt ? Math.max(0, (now - Date.parse(o.sshCheckedAt)) / 1000) : 0;
  const elapsedSec =
    wb?.runtimeSec ?? (slurmElapsed !== null ? slurmElapsed + sinceProbe : Math.max(0, (now - Date.parse(run.createdAt)) / 1000));
  const limitLeftSec =
    slurmElapsed !== null && slurmLimit !== null && o.slurm?.state.startsWith("RUNNING")
      ? Math.max(0, slurmLimit - slurmElapsed - sinceProbe)
      : null;

  const percent = step !== null && totalSteps ? Math.min(100, (step / totalSteps) * 100) : null;
  const remaining = step !== null && step > 0 && totalSteps && step < totalSteps ? totalSteps - step : null;
  const attempt = attemptRate(run.pace ?? null, wb?.stepKey ?? null);
  const etaSec =
    remaining === null ? null : attempt ? remaining / attempt.stepsPerSec : wb?.runtimeSec ? (wb.runtimeSec / step!) * remaining : null;
  // An ended run has no time left to estimate.
  const ended = run.status === "finished" || run.status === "crashed";
  const eta = ended ? null : etaSec;
  return {
    step,
    totalSteps,
    totalSource,
    percent,
    elapsedSec,
    etaSec: eta,
    etaSource: eta === null ? null : attempt ? "attempt" : "runtime",
    attemptSec: attempt?.sec ?? null,
    limitLeftSec: ended ? null : limitLeftSec,
    at: new Date(now).toISOString(),
  };
}

/** A warning when the run will not finish inside its Slurm time limit. */
export function limitWarning(p: Progress): string | null {
  if (p.etaSec === null || p.limitLeftSec === null || p.etaSec <= p.limitLeftSec) return null;
  const h = (s: number) => `${(s / 3600).toFixed(1)} h`;
  return `ETA ${h(p.etaSec)} exceeds the Slurm time left (${h(p.limitLeftSec)})`;
}
