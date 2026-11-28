// Data model shared by the server, the CLI, and (as types) the dashboard.
import { z } from "zod";

/** `fixed`: set by hand after a crash was fixed and the run continued; monitored like `running`. */
export const STATUSES = ["preparing", "running", "fixed", "finished", "crashed"] as const;
export const statusSchema = z.enum(STATUSES);
export type RunStatus = z.infer<typeof statusSchema>;

export const gpuSchema = z.object({
  node: z.string(),
  index: z.number(),
  name: z.string(),
  utilization: z.number().nullable(),
  memoryUsedMiB: z.number().nullable(),
  memoryTotalMiB: z.number().nullable(),
});
export type Gpu = z.infer<typeof gpuSchema>;

export const wandbRefSchema = z.object({
  entity: z.string(),
  project: z.string(),
  runId: z.string(),
});
export type WandbRef = z.infer<typeof wandbRefSchema>;

export const linkSchema = z.object({ label: z.string(), url: z.string() });

/** What the last Slurm probe saw (squeue, or sacct once the job left the queue). */
export const slurmSchema = z.object({
  state: z.string(),
  exitCode: z.string().nullable(),
  reason: z.string().nullable(),
  nodes: z.array(z.string()),
  elapsed: z.string().nullable(),
  timeLimit: z.string().nullable(),
});
export type SlurmObservation = z.infer<typeof slurmSchema>;

export const wandbObservationSchema = z.object({
  state: z.string(),
  displayName: z.string().nullable(),
  heartbeatAt: z.string().nullable(),
  /** Latest training step, read from `stepKey`. */
  lastStep: z.number().nullable(),
  /** History key of the training step (`trainer/global_step` for Lightning, else `_step`). */
  stepKey: z.string().default("_step"),
  host: z.string().nullable(),
  gpuName: z.string().nullable(),
  gpuCount: z.number().nullable(),
  command: z.string().nullable(),
  /** Charted metric keys (history keys without system/ and _ keys). */
  metricKeys: z.array(z.string()),
  /** Seconds of run time at `lastStep` (wandb `_runtime`). */
  runtimeSec: z.number().nullable().default(null),
  /** Total training steps found in the wandb config. */
  configTotalSteps: z.number().nullable().default(null),
});
export type WandbObservation = z.infer<typeof wandbObservationSchema>;

export const observedSchema = z.object({
  slurm: slurmSchema.nullable(),
  /** Process liveness of `pid` (null: no pid or not checked). */
  pidAlive: z.boolean().nullable(),
  /** When `pidAlive` was read. */
  pidAt: z.string().nullable().default(null),
  /** Exit code from a `MLWATCH_EXIT=<code>` line in the log. */
  exitMarker: z.number().nullable(),
  /** Last error-looking line in the log tail (Traceback, CUDA OOM, ...). */
  logError: z.string().nullable(),
  logTail: z.string().nullable(),
  /** Seconds since the log was last written. */
  logAgeSec: z.number().nullable(),
  /** Log size in bytes at the last probe. */
  logSize: z.number().nullable().default(null),
  /**
   * Checks of the attempt that started at `since` (`observeSince`) that found
   * the log larger than at the check before. A log stall needs two: a script
   * that wrote one line and waits in silence has not stopped writing.
   */
  logGrowth: z.object({ since: z.string().nullable(), checks: z.number() }).nullable().default(null),
  wandb: wandbObservationSchema.nullable(),
  gpus: z.array(gpuSchema),
  gpuSource: z.enum(["wandb", "nvidia-smi"]).nullable(),
  gpusAt: z.string().nullable(),
  sshCheckedAt: z.string().nullable(),
  sshError: z.string().nullable(),
  wandbCheckedAt: z.string().nullable(),
  wandbError: z.string().nullable(),
});
export type Observed = z.infer<typeof observedSchema>;

export const emptyObserved = (): Observed => ({
  slurm: null,
  pidAlive: null,
  pidAt: null,
  exitMarker: null,
  logError: null,
  logTail: null,
  logAgeSec: null,
  logSize: null,
  logGrowth: null,
  wandb: null,
  gpus: [],
  gpuSource: null,
  gpusAt: null,
  sshCheckedAt: null,
  sshError: null,
  wandbCheckedAt: null,
  wandbError: null,
});

export const progressSchema = z.object({
  step: z.number().nullable(),
  totalSteps: z.number().nullable(),
  /** Where totalSteps came from. */
  totalSource: z.enum(["manual", "config", "command"]).nullable(),
  /** 0..100, from steps. */
  percent: z.number().nullable(),
  /** Training time so far (wandb runtime, else Slurm elapsed, else since registration). */
  elapsedSec: z.number().nullable(),
  /** Remaining time at the current step rate. */
  etaSec: z.number().nullable(),
  /**
   * The rate behind `etaSec`: "attempt" (steps of this attempt over its time,
   * see `attemptRate`), or "runtime" (all steps over wandb's run time, which
   * also counts earlier attempts of a resumed run).
   */
  etaSource: z.enum(["attempt", "runtime"]).nullable().default(null),
  /** How long the attempt rate has been measured, in seconds. */
  attemptSec: z.number().nullable().default(null),
  /** Remaining Slurm time limit. */
  limitLeftSec: z.number().nullable(),
  /** When these numbers were computed. */
  at: z.string(),
});
export type Progress = z.infer<typeof progressSchema>;

/**
 * Events announced to the owning thread and Telegram. `crashed` and
 * `finished` end an attempt; the others are health events of a live run.
 */
export const EVENTS = ["crashed", "finished", "stalled", "slow", "limit"] as const;
export const eventKindSchema = z.enum(EVENTS);
export type EventKind = z.infer<typeof eventKindSchema>;
export const END_EVENTS: ReadonlySet<EventKind> = new Set(["crashed", "finished"]);

/** One announced event of the current attempt. */
export const eventSchema = z.object({
  kind: eventKindSchema,
  /** When it was last sent, and how many times (`stalled` repeats while it lasts). */
  at: z.string(),
  count: z.number().default(1),
  /** The event in one line, as sent. */
  text: z.string(),
  /** Result per channel: "sent", "queued", the helper's answer, or "not sent: <why>". */
  thread: z.string(),
  telegram: z.string(),
});
export type RunEvent = z.infer<typeof eventSchema>;

/** A step reading: [epoch ms, training step]. */
const readingSchema = z.tuple([z.number(), z.number()]);

/** Step-rate state of the current attempt, for the `slow` event (src/pace.ts). */
export const paceSchema = z.object({
  /** wandb history key the steps come from; another key starts over. */
  stepKey: z.string(),
  /** First reading of the attempt. */
  first: readingSchema,
  /**
   * First reading at which the step had moved past `first`. Until the new
   * attempt connects, wandb still shows the last step of the previous one,
   * so the attempt's own rate is measured from here (src/progress.ts).
   */
  moving: readingSchema.nullable().default(null),
  /** Readings taken outside a slow period, and how many of them saw the step advance. */
  polls: z.number(),
  advances: z.number(),
  /** Recent readings, oldest first: the start of the recent window and what follows. */
  recent: z.array(readingSchema),
  /** The reading at which the current slow period began, and the typical rate (steps/s) it is compared with. */
  slowFrom: readingSchema.nullable(),
  typical: z.number().nullable(),
});
export type Pace = z.infer<typeof paceSchema>;

export const runSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** BB thread that owns the run and gets its event messages: the registering thread, or `--thread`. */
  threadId: z.string().nullable(),
  command: z.string().nullable(),
  /** SSH alias from ~/.ssh/config, or "local" for this machine. */
  host: z.string().nullable(),
  jobId: z.string().nullable(),
  pid: z.number().nullable(),
  logPath: z.string().nullable(),
  wandb: wandbRefSchema.nullable(),
  links: z.array(linkSchema),
  /** Chart groups: each inner list is overlaid in one chart. null: automatic. */
  charts: z.array(z.array(z.string())).nullable(),
  /** History key of the training step, set by the agent (`--step-key`). null: automatic. */
  stepKey: z.string().nullable().default(null),
  /** Total training steps given by the agent (`--total-steps`). */
  totalSteps: z.number().nullable().default(null),
  status: statusSchema,
  statusReason: z.string().nullable(),
  statusSince: z.string(),
  /** Health notes that do not change the status (stalled heartbeat, idle GPUs). */
  warnings: z.array(z.string()),
  /** Set once the crash notification was attempted; its result text. */
  notifiedAt: z.string().nullable(),
  notifyResult: z.string().nullable(),
  archived: z.boolean(),
  observed: observedSchema,
  /** When the run was marked `fixed`, and why. */
  fixedAt: z.string().nullable().default(null),
  fixReason: z.string().nullable().default(null),
  /**
   * Start of the current attempt: registration, a new pid/log/job/wandb run,
   * or a status set by hand. A wandb end state with an older heartbeat
   * belongs to an earlier attempt of the same wandb run and is ignored.
   */
  observeSince: z.string().nullable().default(null),
  /** Log byte offset: exit markers and errors before it belong to an earlier attempt. */
  logBaseline: z.number().nullable().default(null),
  /** Take `logBaseline` from the log size at the next probe. */
  logBaselinePending: z.boolean().default(false),
  progress: progressSchema.nullable().default(null),
  /**
   * Moved from the 0.1.0 KV store while not ended. That store stopped saving
   * once it was full, so this state can be days old and its end may have been
   * announced already: the first end found is recorded without a notification.
   * Cleared once a fresh check sees the run alive, or by `update --status`.
   */
  stale: z.boolean().default(false),
  /** What the owning agent must do when the run finishes or crashes (`--on-finish`, `--on-crash`). */
  onFinish: z.string().nullable().default(null),
  onCrash: z.string().nullable().default(null),
  /** false: no event messages to the owning thread for this run (`--no-thread-notify`). */
  threadNotify: z.boolean().default(true),
  /** Events announced for the current attempt, at most one entry per kind. */
  events: z.array(eventSchema).default([]),
  pace: paceSchema.nullable().default(null),
});
export type Run = z.infer<typeof runSchema>;

/** Longest `--on-finish` / `--on-crash` text. */
export const INSTRUCTION_MAX = 2000;

const clip = <T extends string | null>(value: T, max: number): T =>
  (value !== null && value.length > max ? `${value.slice(0, max - 1)}…` : value) as T;
/** Names of metrics and chart keys are used as given, so a too long one is dropped, not cut. */
const names = (values: string[], count: number) => values.filter((value) => value.length <= 200).slice(0, count);

/**
 * Cap, in place, every field that a log, a command line or wandb can make
 * arbitrarily long, so the size of one stored run has a fixed upper bound
 * (under 200 KB for the worst input) whatever a probe returns. Real runs
 * take a few KB and are far below every cap.
 */
export function boundRun(r: Run): Run {
  r.name = clip(r.name, 200);
  r.command = clip(r.command, 4000);
  r.logPath = clip(r.logPath, 1000);
  r.statusReason = clip(r.statusReason, 1000);
  r.fixReason = clip(r.fixReason, 1000);
  r.notifyResult = clip(r.notifyResult, 500);
  r.warnings = r.warnings.slice(0, 10).map((warning) => clip(warning, 300));
  r.links = r.links.slice(-10).map((link) => ({ label: clip(link.label, 100), url: clip(link.url, 500) }));
  r.charts = r.charts ? r.charts.slice(0, 12).map((group) => names(group, 8)) : null;
  r.onFinish = clip(r.onFinish, INSTRUCTION_MAX);
  r.onCrash = clip(r.onCrash, INSTRUCTION_MAX);
  r.events = r.events.slice(-EVENTS.length).map((event) => ({
    ...event,
    text: clip(event.text, 600),
    thread: clip(event.thread, 300),
    telegram: clip(event.telegram, 300),
  }));
  if (r.pace) r.pace.recent = r.pace.recent.slice(-64);
  const o = r.observed;
  o.logTail = clip(o.logTail, 300);
  o.logError = clip(o.logError, 300);
  o.sshError = clip(o.sshError, 400);
  o.wandbError = clip(o.wandbError, 400);
  // The node probe reads at most 16 nodes; 128 covers 8 GPUs on each.
  o.gpus = o.gpus.slice(0, 128).map((gpu) => ({ ...gpu, node: clip(gpu.node, 64), name: clip(gpu.name, 64) }));
  if (o.slurm) {
    o.slurm.state = clip(o.slurm.state, 100);
    o.slurm.reason = clip(o.slurm.reason, 300);
    o.slurm.nodes = o.slurm.nodes.slice(0, 64).map((node) => clip(node, 64));
  }
  if (o.wandb) {
    o.wandb.displayName = clip(o.wandb.displayName, 200);
    o.wandb.host = clip(o.wandb.host, 200);
    o.wandb.gpuName = clip(o.wandb.gpuName, 100);
    o.wandb.command = clip(o.wandb.command, 4000);
    // Only read right after a poll, to pick the default charts from the full list.
    o.wandb.metricKeys = names(o.wandb.metricKeys, 100);
  }
  return r;
}

/** One chart: overlaid series, each a list of [step, value]. */
export const chartSchema = z.object({
  title: z.string(),
  series: z.array(z.object({ key: z.string(), points: z.array(z.tuple([z.number(), z.number()])) })),
});
export type Chart = z.infer<typeof chartSchema>;

export const historySchema = z.object({ fetchedAt: z.string(), charts: z.array(chartSchema) });
export type History = z.infer<typeof historySchema>;

export const TERMINAL: ReadonlySet<RunStatus> = new Set(["finished", "crashed"]);

export const wandbUrl = (ref: WandbRef, appUrl = "https://wandb.ai") =>
  `${appUrl}/${ref.entity}/${ref.project}/runs/${ref.runId}`;

/**
 * Accepts `https://wandb.ai/<entity>/<project>/runs/<id>` (any host, query
 * and trailing path ignored) or `<entity>/<project>/<id>`.
 */
export function parseWandbRef(value: string): WandbRef | null {
  const text = value.trim();
  const url = /^https?:\/\/[^/]+\/([^/?#]+)\/([^/?#]+)\/runs\/([^/?#]+)/.exec(text);
  if (url) return { entity: url[1]!, project: url[2]!, runId: url[3]! };
  const short = /^([\w.-]+)\/([\w.-]+)\/([\w-]+)$/.exec(text);
  if (short) return { entity: short[1]!, project: short[2]!, runId: short[3]! };
  return null;
}

/** `"train/loss+val/loss,val/acc"` → `[["train/loss","val/loss"],["val/acc"]]`. */
export function parseCharts(value: string): string[][] {
  return value
    .split(",")
    .map((group) => group.split("+").map((key) => key.trim()).filter(Boolean))
    .filter((group) => group.length > 0);
}
