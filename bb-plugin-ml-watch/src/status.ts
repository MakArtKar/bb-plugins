// Status resolution: a pure function of what the probes observed, so every
// rule is testable without SSH or wandb.
import type { Observed, RunStatus } from "./model";

/** A live run that stopped reporting: no wandb heartbeat, or no log write, for `minutes`. */
export type Stall = { source: "wandb" | "log"; minutes: number };
export const stallText = (stall: Stall) =>
  stall.source === "wandb" ? `no wandb heartbeat for ${stall.minutes} min` : `log not written for ${stall.minutes} min`;

export type Resolved = { status: RunStatus; reason: string | null; warnings: string[]; stall: Stall | null };

type Input = {
  observed: Observed;
  hasWandb: boolean;
  hasSlurm: boolean;
  hasPid: boolean;
  now: number;
  stallMinutes: number;
  /** Start of the current attempt (`observeSince`): wandb end states reported before it are stale. */
  since?: number | null;
};

/** Slurm states after which the job no longer runs, other than COMPLETED. */
const SLURM_FAILED = /^(FAILED|TIMEOUT|OUT_OF_MEMORY|NODE_FAIL|CANCELLED|PREEMPTED|BOOT_FAIL|DEADLINE|REVOKED|SPECIAL_EXIT)/;
const SLURM_WAITING = /^(PENDING|CONFIGURING|REQUEUED|REQUEUE_HOLD|REQUEUE_FED|RESV_DEL_HOLD|SUSPENDED|RESIZING)/;

/** Checks that must find the log grown before its silence counts as a stall. */
export const LOG_STALL_WRITES = 2;

const withError = (reason: string, error: string | null) => (error ? `${reason}: ${error}` : reason);

export function resolveStatus(input: Input): Resolved {
  const { observed: o, now } = input;
  const warnings: string[] = [];
  let stall: Stall | null = null;
  const done = (status: RunStatus, reason: string | null): Resolved => ({ status, reason, warnings, stall });

  // 1. An explicit exit marker in the log is the most direct evidence.
  if (o.exitMarker !== null) {
    return o.exitMarker === 0
      ? done("finished", "exit code 0")
      : done("crashed", withError(`exit code ${o.exitMarker}`, o.logError));
  }

  // 2. wandb's own verdict. The attempts of a run (resumed after a crash, moved
  // to another node) write to one wandb run, and the run shows the end of the
  // last attempt until the next one connects. So an end state counts only for
  // the attempt that is watched: not when its last heartbeat is older than the
  // attempt, and not when the watched process was seen alive after it.
  let wb = o.wandb?.state ?? null;
  const ended = wb === "crashed" || wb === "failed" || wb === "killed" || wb === "finished";
  const heartbeat = o.wandb?.heartbeatAt ? Date.parse(o.wandb.heartbeatAt) : null;
  if (ended) {
    const earlier = input.since != null && (heartbeat === null || heartbeat <= input.since);
    const aliveAfter = o.pidAlive === true && o.pidAt !== null && heartbeat !== null && Date.parse(o.pidAt) > heartbeat;
    if (earlier) warnings.push(`wandb still reports "${wb}" from an earlier attempt`);
    else if (aliveAfter) warnings.push(`wandb reports "${wb}", but the process was alive after the last wandb heartbeat`);
    if (earlier || aliveAfter) wb = null;
  }
  if (wb === "crashed" || wb === "failed") return done("crashed", withError(`wandb: ${wb}`, o.logError));
  if (wb === "killed") return done("crashed", withError("wandb: killed", o.logError));
  if (wb === "finished") return done("finished", "wandb: finished");

  // 3. Slurm left the queue.
  const slurm = o.slurm;
  if (slurm && slurm.state.startsWith("COMPLETED")) {
    return done("finished", `Slurm: COMPLETED${slurm.exitCode ? ` (exit ${slurm.exitCode})` : ""}`);
  }
  if (slurm && SLURM_FAILED.test(slurm.state)) {
    const exit = slurm.exitCode && slurm.exitCode !== "0:0" ? ` (exit ${slurm.exitCode})` : "";
    return done("crashed", withError(`Slurm: ${slurm.state.split(" ")[0]}${exit}`, o.logError));
  }

  // 4. The process is gone without an exit marker.
  if (o.pidAlive === false) {
    if (o.logError) return done("crashed", `process exited: ${o.logError}`);
    if (input.hasWandb && wb === "running") {
      // wandb marks the run crashed once its heartbeat times out; wait for it.
      warnings.push("process is gone but wandb still reports running");
    } else {
      return done("finished", "process exited (no MLWATCH_EXIT marker in the log)");
    }
  }

  // 5. Still queued.
  if (slurm && SLURM_WAITING.test(slurm.state)) {
    return done("preparing", `Slurm: ${slurm.state}${slurm.reason && slurm.reason !== "None" ? ` (${slurm.reason})` : ""}`);
  }

  // Health notes for a live run.
  const stallMs = input.stallMinutes * 60_000;
  if (wb === "running" && o.wandb?.heartbeatAt) {
    const age = now - Date.parse(o.wandb.heartbeatAt);
    if (age > stallMs) stall = { source: "wandb", minutes: Math.round(age / 60_000) };
  }
  // A silent log is a stall only after the log was seen growing in this
  // attempt: a script that wrote one line and waits (for a checkpoint, for
  // another run) never stopped writing.
  const growth = o.logGrowth;
  const sameAttempt = growth !== null && (growth.since === null ? null : Date.parse(growth.since)) === (input.since ?? null);
  const logWrites = sameAttempt ? growth.checks : 0;
  if (!stall && !input.hasWandb && o.logAgeSec !== null && o.logAgeSec * 1000 > stallMs && logWrites >= LOG_STALL_WRITES) {
    stall = { source: "log", minutes: Math.round(o.logAgeSec / 60) };
  }
  if (stall) warnings.push(stallText(stall));
  const util = o.gpus.map((gpu) => gpu.utilization).filter((value): value is number => value !== null);
  // Only a recent reading counts: an old snapshot may predate training.
  const gpusFresh = o.gpusAt !== null && now - Date.parse(o.gpusAt) < 15 * 60_000;
  if (gpusFresh && util.length > 0 && util.every((value) => value < 5)) warnings.push("all GPUs idle (<5% utilization)");

  // 6. Alive: running once training produces metrics.
  if (input.hasWandb) {
    if (wb === "running" && (o.wandb?.lastStep ?? 0) > 0) return done("running", null);
    if (wb === "running") return done("preparing", "wandb run started; waiting for the first metrics");
    if (slurm?.state.startsWith("RUNNING") || o.pidAlive) return done("preparing", "waiting for the wandb run");
    return done("preparing", o.wandbError ? `wandb: ${o.wandbError}` : "waiting for the wandb run");
  }
  if (slurm?.state.startsWith("RUNNING") || o.pidAlive) return done("running", null);
  if (!input.hasSlurm && !input.hasPid) {
    return done("running", o.logAgeSec !== null ? null : "nothing to check: add --job, --pid, --log or --wandb");
  }
  return done("preparing", o.sshError ? `not checked: ${o.sshError}` : "not checked yet");
}
