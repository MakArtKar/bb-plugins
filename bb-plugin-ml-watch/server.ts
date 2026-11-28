// bb-plugin-ml-watch — a dashboard of ML runs that agents register with
// `bb ml-watch add`, and a script-only health monitor for them.
//
// No agent is involved after registration, so monitoring costs no tokens:
// - wandb runs: one GraphQL request per poll gives state, heartbeat, command,
//   node, GPU use and metric history (no SSH);
// - Slurm jobs, plain processes and log files: probe.sh over one multiplexed
//   SSH connection per host, only while wandb cannot answer (queued jobs,
//   runs without wandb, the reason of a crash);
// - a run event (crashed, finished, stalled, slow, will hit the time limit)
//   sends one message to the thread that owns the run and one Telegram
//   message through the shared send-telegram helper. Nothing is sent while
//   nothing happens.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { eventLine, eventMessage } from "./src/events";
import {
  emptyObserved,
  END_EVENTS,
  EVENTS,
  historySchema,
  INSTRUCTION_MAX,
  parseCharts,
  parseWandbRef,
  runSchema,
  STATUSES,
  TERMINAL,
  wandbUrl,
  type EventKind,
  type Gpu,
  type History,
  type Run,
  type RunStatus,
} from "./src/model";
import { helperPath, sendTelegram, telegramMessage } from "./src/notify";
import { observePace, slowText } from "./src/pace";
import { nodeCommand, parseNode, parseProbe, probeScript, type ProbeResult } from "./src/probe";
import { blockedReason, lastLines, PENALTY, PENALTY_MS, resolveTarget, runOnHost, runOnNode } from "./src/ssh";
import { computeProgress, limitWarning } from "./src/progress";
import { resolveStatus, stallText } from "./src/status";
import { openStore } from "./src/store";
import { autoCharts, createWandbClient, findApiKey, type WandbClient } from "./src/wandb";

export type { Chart, Gpu, History, Progress, Run, RunStatus } from "./src/model";

const snapshotSchema = z.object({
  runs: z.array(runSchema),
  checking: z.boolean(),
  lastCycleAt: z.string().nullable(),
  notice: z.string().nullable(),
  wandbAppUrl: z.string(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const idInput = z.object({ id: z.string().min(1).max(64) }).strict();

export const rpcContract = defineRpcContract({
  snapshot: { input: z.null(), output: snapshotSchema },
  history: { input: idInput, output: historySchema.nullable() },
  refresh: { input: z.object({ id: z.string().max(64).nullable() }).strict(), output: snapshotSchema },
  archive: { input: z.object({ id: z.string().min(1).max(64), archived: z.boolean() }).strict(), output: snapshotSchema },
  remove: { input: idInput, output: snapshotSchema },
});

const CHANGED = "ml-watch-changed";
const pluginDir = dirname(fileURLToPath(import.meta.url));
const nowIso = () => new Date().toISOString();
/**
 * A stall that lasts is reported again after this long, this many times in
 * all: each notice starts an agent turn, and a job that idles for days must
 * not start one every 2 h.
 */
const STALL_REPEAT_MS = 2 * 3600_000;
const STALL_NOTICES = 3;
/** The ETA of a younger run still carries its start-up time; no `limit` event before this. */
/** Minutes of the attempt's own step rate before the time-limit event. */
const LIMIT_MIN_ATTEMPT_SEC = 30 * 60;

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    pollSeconds: {
      type: "number",
      label: "wandb poll interval (s)",
      description: "How often active runs are checked through the wandb API (HTTPS, no SSH).",
      default: 120,
    },
    sshPollSeconds: {
      type: "number",
      label: "SSH poll interval (s)",
      description:
        "How often queued jobs and runs without wandb are probed over SSH. Keep this long: ZIH penalizes frequent logins.",
      default: 300,
    },
    stallMinutes: {
      type: "number",
      label: "Stalled after (min)",
      description: "A live run with no wandb heartbeat or log write for this long is reported as stalled, and again every 2 h while it lasts (three notices at most). A log counts only after two checks found it growing, so a script that waits in silence is not stalled.",
      default: 30,
    },
    slowFactor: {
      type: "number",
      label: "Slow: step-rate factor",
      description: "A run is slow when its recent step rate is this many times below its own typical rate.",
      experimental_schema: z.number().min(1.1).max(100),
      default: 1.5,
    },
    slowMinutes: {
      type: "number",
      label: "Slow: after (min)",
      description: "How long the step rate must stay low before the run is reported as slow. Set it above your longest validation phase.",
      experimental_schema: z.number().min(5).max(1440),
      default: 30,
    },
    notifyThread: {
      type: "boolean",
      label: "Message the owning thread on run events",
      description:
        "Crashed, finished, stalled, slow, and will-hit-the-time-limit events send one message to the bb thread that registered the run.",
      default: true,
    },
    nodeGpuProbe: {
      type: "boolean",
      label: "Read GPUs on compute nodes",
      description: "For Slurm runs without wandb GPU data, ssh to the job's nodes for nvidia-smi.",
      default: true,
    },
    notifyFinished: {
      type: "boolean",
      label: "Also send finished runs to Telegram",
      description: "Crashed, stalled, slow and time-limit events are always sent to Telegram. The owning thread gets finished runs in any case.",
      default: false,
    },
    telegramHelper: {
      type: "string",
      label: "send-telegram helper",
      description: "Path to send_telegram/cli.py. Empty: $AGENTS_HOME/clis/send-telegram/send_telegram/cli.py.",
      default: "",
    },
    wandbApiUrl: { type: "string", label: "wandb API URL", default: "https://api.wandb.ai" },
    wandbAppUrl: { type: "string", label: "wandb app URL", default: "https://wandb.ai" },
    wandbApiKey: {
      type: "string",
      label: "wandb API key",
      description: "Empty: WANDB_API_KEY, then ~/.netrc.",
      secret: true,
      default: "",
    },
  });

  const asset = (name: string) =>
    readFile(join(pluginDir, name), "utf8").catch(() => readFile(join(pluginDir, "..", name), "utf8"));
  const probe = await asset("probe.sh");

  // --- storage -------------------------------------------------------------
  // Runs and chart history: one database row each (src/store.ts). KV keeps
  // only small state (the last cycle time, SSH gates).
  const store = await openStore(bb.storage, (message) => bb.log.info(message));
  const runs: Run[] = store.loadRuns();
  let lastCycleAt: string | null = (await bb.storage.kv.get<string>("lastCycleAt")) ?? null;
  let notice: string | null = null;
  /** Last SSH probe and last wandb chart fetch per run (memory only). */
  const lastSsh = new Map<string, number>();
  const chartsStep = new Map<string, string>();

  async function save() {
    // Keep the newest 200 runs; archived ones go first.
    if (runs.length > 200) {
      const drop = runs
        .filter((r) => r.archived)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
        .slice(0, runs.length - 200);
      for (const r of drop) {
        runs.splice(runs.indexOf(r), 1);
        store.deleteHistory(r.id);
      }
    }
    store.saveRuns(runs);
    bb.realtime.publish(CHANGED, {});
  }

  const snapshot = async (): Promise<Snapshot> => ({
    runs: [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    checking: cycle !== null,
    lastCycleAt,
    notice,
    wandbAppUrl: (await settings.get()).wandbAppUrl.replace(/\/$/, ""),
  });

  const find = (id: string) => runs.find((r) => r.id === id || r.id.startsWith(id)) ?? null;

  // --- wandb ---------------------------------------------------------------
  let wandbClient: { key: string; url: string; client: WandbClient } | null = null;
  async function wandb(): Promise<WandbClient | string> {
    const s = await settings.get();
    const key = await findApiKey(s.wandbApiUrl, s.wandbApiKey);
    if (!key) return "no wandb API key (setting, WANDB_API_KEY or ~/.netrc)";
    if (!wandbClient || wandbClient.key !== key || wandbClient.url !== s.wandbApiUrl) {
      wandbClient = { key, url: s.wandbApiUrl, client: createWandbClient(s.wandbApiUrl, key) };
    }
    return wandbClient.client;
  }

  async function pollWandb(r: Run, client: WandbClient, forceCharts: boolean) {
    if (!r.wandb) return;
    try {
      const { observation, gpus, gpusAt } = await client.fetchRun(r.wandb, r.stepKey);
      r.observed.wandb = observation;
      r.observed.wandbError = null;
      // The fresher source wins: an nvidia-smi snapshot from before training
      // started must not hide live wandb system metrics.
      const current = r.observed.gpusAt ? Date.parse(r.observed.gpusAt) : 0;
      if (gpus.length > 0 && (!gpusAt || Date.parse(gpusAt) >= current)) {
        r.observed.gpus = gpus;
        r.observed.gpuSource = "wandb";
        r.observed.gpusAt = gpusAt;
      }
      if (!r.command && observation.command) r.command = observation.command;
      const step = `${observation.stepKey}:${observation.lastStep}`;
      if (forceCharts || chartsStep.get(r.id) !== step) {
        const groups = r.charts ?? autoCharts(observation.metricKeys);
        const charts = await client.fetchCharts(r.wandb, groups, observation.stepKey);
        const history: History = { fetchedAt: nowIso(), charts };
        store.setHistory(r.id, history);
        chartsStep.set(r.id, step);
      }
    } catch (error) {
      r.observed.wandbError = error instanceof Error ? error.message : String(error);
    }
    r.observed.wandbCheckedAt = nowIso();
  }

  // --- SSH -----------------------------------------------------------------
  /** Paused servers (penalty or backoff), keyed by HostName; persisted across reloads. */
  type Gate = { until: number; message: string; failures: number };
  const gates = new Map<string, Gate>(Object.entries((await bb.storage.kv.get<Record<string, Gate>>("gates")) ?? {}));
  const saveGates = () => bb.storage.kv.set("gates", Object.fromEntries(gates));
  const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

  function applyProbe(r: Run, result: ProbeResult | undefined) {
    const o = r.observed;
    o.sshCheckedAt = nowIso();
    o.sshError = result?.error ?? null;
    if (!result) return;
    if (result.slurm) o.slurm = result.slurm;
    if (result.pidAlive !== undefined) {
      o.pidAlive = result.pidAlive;
      o.pidAt = nowIso();
    }
    if (result.logAgeSec !== undefined) {
      // The log was read, so every log field is current: absent means not in the log.
      const size = result.logSize ?? null;
      if (size !== null && r.logBaselinePending) {
        r.logBaseline = size;
        r.logBaselinePending = false;
      } else if (size !== null && r.logBaseline !== null && size < r.logBaseline) {
        r.logBaseline = null; // truncated or replaced
      }
      // Markers and errors before the baseline belong to an earlier attempt.
      const fresh = (offset: number | undefined) => r.logBaseline === null || (offset ?? 0) >= r.logBaseline;
      const grew = o.logSize !== null && size !== null && size > o.logSize;
      const counted = o.logGrowth?.since === r.observeSince ? o.logGrowth.checks : 0;
      o.logGrowth = { since: r.observeSince, checks: counted + (grew ? 1 : 0) };
      o.logAgeSec = result.logAgeSec;
      o.logSize = size;
      o.exitMarker = result.exitMarker !== undefined && fresh(result.exitOffset) ? result.exitMarker : null;
      o.logError = result.logError !== undefined && fresh(result.errorOffset) ? result.logError : null;
      o.logTail = result.logTail ?? null;
    }
    if (result.wandbUrl && !r.wandb) r.wandb = parseWandbRef(result.wandbUrl);
    if (result.gpus.length > 0) {
      o.gpus = result.gpus;
      o.gpuSource = "nvidia-smi";
      o.gpusAt = nowIso();
    }
  }

  /** Runs whose next check must include SSH even while wandb is healthy. */
  const sshRecheck = new Set<string>();

  /**
   * Forget observations that no longer describe the run: after a new pid,
   * log, job or wandb run, or a status set by hand. SSH is re-probed at once.
   */
  function resetObservations(r: Run, what: { process?: boolean; logChanged?: boolean; job?: boolean; wandb?: boolean }) {
    const o = r.observed;
    if (what.process || what.logChanged) {
      o.pidAlive = null;
      o.pidAt = null;
      o.exitMarker = null;
      o.logError = null;
      o.logTail = null;
      o.logAgeSec = null;
      o.logSize = null;
      o.logGrowth = null;
    }
    if (what.logChanged) {
      r.logBaseline = null;
      r.logBaselinePending = false;
    } else if (what.process && r.logPath) {
      // Same log, new attempt: ignore what the log already holds.
      r.logBaselinePending = true;
    }
    if (what.job) o.slurm = null;
    if (what.wandb) {
      o.wandb = null;
      o.wandbError = null;
      o.wandbCheckedAt = null;
      if (o.gpuSource === "wandb") {
        o.gpus = [];
        o.gpuSource = null;
        o.gpusAt = null;
      }
      chartsStep.delete(r.id);
      store.deleteHistory(r.id);
    }
    if (what.process || what.logChanged || what.job) {
      o.sshError = null;
      sshRecheck.add(r.id);
    }
    r.progress = null;
    // A new attempt: its health events may be announced again, and its step
    // rate is measured from scratch. (The end events go when the run leaves
    // its end state, see setStatus.)
    r.events = r.events.filter((event) => END_EVENTS.has(event.kind));
    r.pace = null;
  }

  async function probeHost(host: string, list: Run[]) {
    const setError = (message: string) => {
      for (const r of list) {
        r.observed.sshError = message;
        r.observed.sshCheckedAt = nowIso();
      }
    };
    let target: Awaited<ReturnType<typeof resolveTarget>> | null = null;
    if (host !== "local") {
      target = await resolveTarget(host);
      if (typeof target === "string") return setError(target);
      const gate = gates.get(target.hostName);
      if (gate && gate.until > Date.now()) return setError(gate.message);
    }
    const script = probeScript(
      probe,
      list.map((r) => ({ id: r.id, jobId: r.jobId, pid: r.jobId ? null : r.pid, logPath: r.logPath })),
    );
    const result = await runOnHost(host, script, 90_000);
    const hostName = target && typeof target !== "string" ? target.hostName : null;
    if (hostName && PENALTY.test(result.stderr)) {
      const until = Date.now() + PENALTY_MS;
      gates.set(hostName, { until, failures: 0, message: `sshd refuses this address (penalty) — paused until ${clock(until)}` });
      await saveGates();
      return setError(gates.get(hostName)!.message);
    }
    const parsed = parseProbe(result.stdout);
    if (result.code !== 0 && parsed.size === 0) {
      const reason = lastLines(result.stderr) || `exit ${result.code}`;
      if (hostName) {
        const failures = (gates.get(hostName)?.failures ?? 0) + 1;
        const until = Date.now() + Math.min(120_000 * 2 ** failures, 30 * 60_000);
        gates.set(hostName, { until, failures, message: `${reason} — next attempt after ${clock(until)}` });
        await saveGates();
      }
      return setError(reason);
    }
    if (hostName && gates.delete(hostName)) await saveGates();
    for (const r of list) applyProbe(r, parsed.get(r.id));
    if (target && typeof target !== "string") await probeNodes(target, list);
  }

  /** nvidia-smi and pid checks on the compute nodes of running Slurm jobs. */
  async function probeNodes(target: Exclude<Awaited<ReturnType<typeof resolveTarget>>, string>, list: Run[]) {
    const { nodeGpuProbe } = await settings.get();
    const wanted = list.filter(
      (r) =>
        r.observed.slurm?.state.startsWith("RUNNING") &&
        r.observed.slurm.nodes.length > 0 &&
        (r.pid !== null || (nodeGpuProbe && r.observed.gpuSource !== "wandb")),
    );
    await Promise.all(
      wanted.map(async (r) => {
        const nodes = r.observed.slurm!.nodes.slice(0, 16);
        const gpus: Gpu[] = [];
        let alive = false;
        const errors: string[] = [];
        await Promise.all(
          nodes.map(async (node) => {
            const out = await runOnNode(target, node, nodeCommand(r.pid ? [r.pid] : []), 45_000);
            const { gpus: nodeGpus, alive: pids } = parseNode(node, out.stdout);
            if (nodeGpus.length === 0 && out.code !== 0) errors.push(`${node}: ${lastLines(out.stderr)}`);
            gpus.push(...nodeGpus);
            if (r.pid && pids.has(r.pid)) alive = true;
          }),
        );
        if (r.pid !== null && errors.length === 0) {
          r.observed.pidAlive = alive;
          r.observed.pidAt = nowIso();
        }
        if (gpus.length > 0) {
          r.observed.gpus = gpus.sort((a, b) => a.node.localeCompare(b.node) || a.index - b.index);
          r.observed.gpuSource = "nvidia-smi";
          r.observed.gpusAt = nowIso();
        }
        if (errors.length > 0) r.observed.sshError = errors.join("; ").slice(0, 400);
      }),
    );
  }

  // --- the check cycle -----------------------------------------------------
  let cycle: Promise<void> | null = null;
  let lastTick = Date.now();
  let lastWake = 0;

  function setStatus(r: Run, status: RunStatus, reason: string | null) {
    if (r.status !== status) {
      r.statusSince = nowIso();
      // A run that leaves its end state runs again: its next end is a new event.
      if (TERMINAL.has(r.status) && !TERMINAL.has(status)) r.events = r.events.filter((event) => !END_EVENTS.has(event.kind));
    }
    r.status = status;
    r.statusReason = reason;
  }

  // --- events --------------------------------------------------------------
  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);

  /** Why a thread cannot get a message (not found, deleted, archived), or null. */
  async function threadBlock(threadId: string): Promise<string | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.deletedAt != null) return `not sent: thread ${threadId} was deleted`;
      if (thread.archivedAt != null) return `not sent: thread ${threadId} is archived`;
      return null;
    } catch (error) {
      return `not sent: thread ${threadId} not found (${errorText(error)})`;
    }
  }

  /** One message into a thread that exists and is not archived. Returns what happened. */
  async function tellThread(threadId: string, text: string): Promise<string> {
    const blocked = await threadBlock(threadId);
    if (blocked) return blocked;
    const input = [{ type: "text" as const, text, mentions: [] }];
    try {
      // Into a running turn, not behind it: a turn can last an hour or more,
      // and an agent that waits in it for this run must hear of the event now.
      // An idle thread starts a turn of its own.
      const sent = await bb.sdk.threads.send({ threadId, mode: "steer-if-active", input });
      return sent.delivery;
    } catch {
      // A turn that cannot take the message now (stopping, host away): queue it behind the turn.
      try {
        const sent = await bb.sdk.threads.send({ threadId, mode: "queue-if-active", input });
        return sent.delivery;
      } catch (error) {
        return `failed: ${errorText(error)}`;
      }
    }
  }

  /** Why the run sends no messages to a thread, or null when it does. */
  const threadOff = (r: Run, notifyThread: boolean) =>
    !notifyThread
      ? "not sent: the notifyThread setting is off"
      : !r.threadNotify
        ? "not sent: thread messages are off for this run"
        : !r.threadId
          ? "not sent: the run has no owning thread"
          : null;

  /**
   * Why each channel stays silent for an event of this run, or null when it
   * is used. `fromThread`: the thread whose own command caused the event.
   */
  function channelSkips(
    r: Run,
    kind: EventKind,
    s: { notifyThread: boolean; notifyFinished: boolean },
    fromThread: string | null,
    byHand: boolean,
  ) {
    const silent = r.archived
      ? "not sent: the run is archived"
      : r.stale
        ? "not sent: the run ended while its stored state was out of date"
        : null;
    const thread = threadOff(r, s.notifyThread) ?? (fromThread === r.threadId ? "not sent: the status was set from this thread" : null);
    // Whoever set the status knows it; agents mark runs they stopped on purpose.
    const telegram = byHand
      ? "not sent: the status was set by hand"
      : kind === "finished" && !s.notifyFinished
        ? "not sent: the notifyFinished setting is off"
        : // Agents turn thread messages off for scripts that wait in silence.
          kind === "stalled" && !r.threadNotify
          ? "not sent: thread messages are off for this run"
          : null;
    return { thread: silent ?? thread, telegram: silent ?? telegram };
  }

  /**
   * Announce one event of a run: one message to the owning thread and one to
   * Telegram. Each kind is sent once per attempt (`stalled` again every 2 h
   * while it lasts, three times at most) and never for an archived run.
   * `what` is the event in one phrase; `byHand`: a status set with `update --status`.
   */
  async function emit(r: Run, kind: EventKind, what: string, fromThread: string | null = null, byHand = false) {
    const sent = r.events.find((event) => event.kind === kind);
    const repeat = kind === "stalled" && sent !== undefined && sent.count < STALL_NOTICES && Date.now() - Date.parse(sent.at) >= STALL_REPEAT_MS;
    if (sent && !repeat) return;
    const end = END_EVENTS.has(kind);
    // Only the end of an archived or stale run is recorded (as not sent), so that it is not announced later.
    if ((r.archived || r.stale) && !end) return;
    const count = (sent?.count ?? 0) + 1;
    const detail = count === 1 ? what : `${what} (notice ${count} of ${STALL_NOTICES}${count === STALL_NOTICES ? ", the last one" : ""})`;
    // The texts are built and the event is recorded before the first await: a
    // check and a command that find the same event at the same time send it once.
    const at = nowIso();
    const text = eventLine(r, kind, detail);
    const message = eventMessage(r, kind, detail);
    const telegramText = telegramMessage(r, kind, detail);
    const record = (thread: string, telegram: string) => {
      r.events = [...r.events.filter((event) => event.kind !== kind), { kind, at, count, text, thread, telegram }];
    };
    record("sending", "sending");
    const s = await settings.get();
    const skip = channelSkips(r, kind, s, fromThread, byHand);
    const thread = skip.thread ?? (await tellThread(r.threadId!, message));
    const telegram = skip.telegram ?? (await sendTelegram(helperPath(s.telegramHelper), telegramText));
    record(thread, telegram);
    if (end) r.stale = false;
    // As before events: a Telegram attempt for the end of the run closes it.
    if (end && !r.notifiedAt && (kind === "crashed" || s.notifyFinished)) {
      r.notifiedAt = at;
      r.notifyResult = telegram;
    }
    bb.log.info(`event ${kind} for ${r.id}: thread ${thread}; telegram ${telegram}`);
  }

  /** Announce that the run crashed or finished. */
  const emitEnd = (r: Run, fromThread: string | null = null, byHand = false) =>
    emit(r, r.status === "crashed" ? "crashed" : "finished", r.statusReason ?? (r.status === "crashed" ? "unknown reason" : ""), fromThread, byHand);

  /** The step rate of a training run, read at this poll; a slow period once it has lasted `slowMinutes`. */
  function trackPace(r: Run, slowFactor: number, slowMinutes: number) {
    const wb = r.observed.wandb;
    if (!wb || wb.state !== "running" || wb.lastStep === null || wb.lastStep <= 0) return null;
    // Past the last step the run evaluates or uploads: no steps is normal then.
    const total = r.progress?.totalSteps ?? null;
    if (total !== null && wb.lastStep >= total) return null;
    const { pace, slow } = observePace(r.pace, { at: Date.now(), step: wb.lastStep, stepKey: wb.stepKey }, { slowFactor, slowMinutes });
    r.pace = pace;
    return slow;
  }

  async function checkNow(ids: string[] | null, force: boolean): Promise<void> {
    // A request during a cycle (e.g. a new run) runs right after it.
    if (cycle) return force ? cycle.then(() => checkNow(ids, force)) : cycle;
    cycle = (async () => {
      bb.realtime.publish(CHANGED, {});
      const s = await settings.get();
      const now = Date.now();
      /** A probe that answered in this cycle, without an error. */
      const checkedNow = (at: string | null, error: string | null) => at !== null && error === null && Date.parse(at) >= now;
      const active = runs.filter(
        // Explicit ids include archived and finished runs.
        (r) => (ids ? ids.includes(r.id) : !r.archived && (!TERMINAL.has(r.status) || (r.status === "crashed" && !r.notifiedAt))),
      );
      if (active.length === 0) return;

      // 1. wandb (HTTPS only).
      const client = await wandb();
      if (typeof client !== "string") await Promise.all(active.map((r) => pollWandb(r, client, force)));
      else for (const r of active) if (r.wandb) r.observed.wandbError = client;

      // 2. SSH, only for what wandb cannot answer.
      const blocked = blockedReason() ?? (now - lastWake < 60_000 ? "just woke from sleep" : null);
      notice = blocked ? `SSH checks skipped: ${blocked}` : null;
      const sshDue = active.filter((r) => {
        if (!r.host || (!r.jobId && r.pid === null && !r.logPath)) return false;
        const wb = r.observed.wandb?.state;
        const needed =
          sshRecheck.has(r.id) ||
          !r.wandb ||
          r.observed.wandbError !== null ||
          r.status === "preparing" ||
          // Whether the process outlived the end that wandb reports (see
          // resolveStatus), and the log error line of a crash for its
          // notification; a stale end sends none.
          ((wb === "crashed" || wb === "failed" || wb === "killed" || wb === "finished") && !r.notifiedAt && !r.stale);
        const due = force || now - (lastSsh.get(r.id) ?? 0) >= s.sshPollSeconds * 1000;
        return needed && due;
      });
      if (!blocked && sshDue.length > 0) {
        const byHost = new Map<string, Run[]>();
        for (const r of sshDue) byHost.set(r.host!, [...(byHost.get(r.host!) ?? []), r]);
        for (const r of sshDue) {
          lastSsh.set(r.id, now);
          sshRecheck.delete(r.id);
        }
        await Promise.all([...byHost].map(([host, list]) => probeHost(host, list)));
        // A wandb URL found in a log: read that run right away.
        if (typeof client !== "string") {
          await Promise.all(sshDue.filter((r) => r.wandb && !r.observed.wandbCheckedAt).map((r) => pollWandb(r, client, true)));
        }
      }

      // 3. Status, then events.
      for (const r of active) {
        const before = r.status;
        const resolved = resolveStatus({
          observed: r.observed,
          hasWandb: r.wandb !== null,
          hasSlurm: r.jobId !== null,
          hasPid: r.pid !== null,
          now: Date.now(),
          stallMinutes: s.stallMinutes,
          since: r.observeSince ? Date.parse(r.observeSince) : null,
        });
        if (TERMINAL.has(r.status) && r.notifiedAt !== null) {
          // An ended run (checked explicitly, e.g. archived) gets fresh data but
          // keeps its status and reason; --status fixed/running reopens it.
        } else if (r.status === "fixed" && (resolved.status === "preparing" || resolved.status === "running")) {
          // Stays "fixed" while it is alive; a new crash or the finish replaces it.
          r.statusReason = [
            resolved.status === "running" ? "running" : `preparing${resolved.reason ? `: ${resolved.reason}` : ""}`,
            r.fixReason ? `fixed: ${r.fixReason}` : null,
          ]
            .filter(Boolean)
            .join(" · ");
        } else {
          setStatus(r, resolved.status, resolved.reason);
        }
        r.progress = computeProgress(r, Date.now());
        const training = r.status === "running" || r.status === "fixed";
        const overLimit = training ? limitWarning(r.progress) : null;
        r.warnings = TERMINAL.has(r.status) ? [] : overLimit ? [...resolved.warnings, overLimit] : resolved.warnings;
        r.updatedAt = nowIso();
        if (TERMINAL.has(r.status)) {
          // The end is an event when it is found, not on later checks of an ended
          // run. A crash stays open until its notification was attempted.
          if (r.status !== before || (r.status === "crashed" && !r.notifiedAt)) await emitEnd(r);
          continue;
        }
        // Health events need a reading taken in this cycle: an unreachable wandb
        // API or SSH host must not look like a stalled or slow run.
        const wandbNow = checkedNow(r.observed.wandbCheckedAt, r.observed.wandbError);
        const sshNow = checkedNow(r.observed.sshCheckedAt, r.observed.sshError);
        if (r.stale && (wandbNow || sshNow)) r.stale = false; // seen alive: its end is news again
        const stall = resolved.stall && (resolved.stall.source === "wandb" ? wandbNow : sshNow) ? resolved.stall : null;
        if (stall) await emit(r, "stalled", stallText(stall));
        const slow = training && wandbNow ? trackPace(r, s.slowFactor, s.slowMinutes) : null;
        if (slow && !stall) await emit(r, "slow", slowText(slow));
        // Only this attempt's own rate: wandb's run time also counts earlier attempts.
        const attemptEta = r.progress.etaSource === "attempt" && (r.progress.attemptSec ?? 0) >= LIMIT_MIN_ATTEMPT_SEC;
        if (overLimit && wandbNow && attemptEta) await emit(r, "limit", overLimit);
      }
      lastCycleAt = nowIso();
      await bb.storage.kv.set("lastCycleAt", lastCycleAt);
    })()
      .catch((error: unknown) => {
        bb.log.error(`check failed: ${error instanceof Error ? error.stack : String(error)}`);
      })
      .finally(async () => {
        cycle = null;
        await save();
      });
    return cycle;
  }

  bb.background.service("monitor", {
    async start(signal) {
      while (!signal.aborted) {
        const now = Date.now();
        // A tick far later than scheduled means the machine slept.
        if (now - lastTick > 90_000) lastWake = now;
        lastTick = now;
        const { pollSeconds } = await settings.get();
        if (!lastCycleAt || now - Date.parse(lastCycleAt) >= Math.max(30, pollSeconds) * 1000) await checkNow(null, false);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 15_000);
          signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
        });
      }
    },
  });

  // --- registration --------------------------------------------------------
  type Fields = {
    name?: string;
    host?: string;
    job?: string;
    pid?: number;
    log?: string;
    cmd?: string;
    wandb?: string;
    charts?: string;
    "total-steps"?: number;
    "step-key"?: string;
    link?: string[];
    "on-finish"?: string;
    "on-crash"?: string;
    "no-thread-notify"?: boolean;
    "thread-notify"?: boolean;
  };

  /** The thread named by `--thread`, checked to exist. "": none. undefined: the flag was not given. */
  async function threadOption(value: string | undefined): Promise<string | null | undefined> {
    const id = value?.trim();
    if (id === undefined || id === "") return id === undefined ? undefined : null;
    await bb.sdk.threads.get({ threadId: id }).catch(() => {
      throw new PluginCliError(`no thread ${id}`, { code: "thread_not_found", hint: "Pass a thread id (thr_...) from `bb thread list`." });
    });
    return id;
  }

  function applyFields(r: Run, f: Fields) {
    const before = { host: r.host, job: r.jobId, pid: r.pid, log: r.logPath, wandb: r.wandb ? wandbUrl(r.wandb) : null };
    if (f.name !== undefined) r.name = f.name.trim() || r.name;
    if (f.host !== undefined) r.host = f.host.trim() || null;
    if (f.job !== undefined) r.jobId = f.job.trim() || null;
    if (f.pid !== undefined) r.pid = f.pid > 0 ? f.pid : null;
    if (f.log !== undefined) r.logPath = f.log.trim() || null;
    if (f.cmd !== undefined) r.command = f.cmd.trim() || null;
    if (f.wandb !== undefined) {
      if (f.wandb.trim() === "") r.wandb = null;
      else {
        const ref = parseWandbRef(f.wandb);
        if (!ref) {
          throw new PluginCliError(`cannot parse wandb run "${f.wandb}"`, {
            code: "bad_wandb",
            hint: "Use https://wandb.ai/<entity>/<project>/runs/<id> or <entity>/<project>/<id>.",
          });
        }
        r.wandb = ref;
      }
    }
    if (f["step-key"] !== undefined) r.stepKey = f["step-key"].trim() || null;
    if (f["total-steps"] !== undefined) r.totalSteps = f["total-steps"] > 0 ? f["total-steps"] : null;
    if (f.charts !== undefined) r.charts = f.charts.trim() === "" ? null : parseCharts(f.charts);
    for (const link of f.link ?? []) {
      const match = /^([^=]+)=(https?:\/\/.+)$/.exec(link.trim());
      if (!match) throw new PluginCliError(`bad --link "${link}"`, { code: "bad_link", hint: "Use --link label=https://..." });
      r.links = [...r.links.filter((l) => l.label !== match[1]), { label: match[1]!.trim(), url: match[2]! }];
    }
    for (const [flag, field] of [["on-finish", "onFinish"], ["on-crash", "onCrash"]] as const) {
      const text = f[flag]?.trim();
      if (text === undefined) continue;
      if (text.length > INSTRUCTION_MAX) {
        throw new PluginCliError(`--${flag} has ${text.length} characters; the limit is ${INSTRUCTION_MAX}`, {
          code: "too_long",
          hint: "Name the next step in a few sentences. Put long instructions in a file and name the file.",
        });
      }
      r[field] = text || null;
    }
    if (f["no-thread-notify"]) r.threadNotify = false;
    if (f["thread-notify"]) r.threadNotify = true;
    if (r.jobId && !/^\d+(_\d+)?$/.test(r.jobId)) {
      throw new PluginCliError(`bad Slurm job id "${r.jobId}"`, { code: "bad_job", hint: "Pass the numeric id from sbatch/squeue." });
    }
    if ((r.jobId || r.pid !== null || r.logPath) && !r.host) {
      throw new PluginCliError("--job, --pid and --log need --host", {
        code: "missing_host",
        hint: "Add --host <ssh-alias> (from ~/.ssh/config) or --host local.",
      });
    }
    const hostChanged = r.host !== before.host;
    const wandbChanged = (r.wandb ? wandbUrl(r.wandb) : null) !== before.wandb;
    const logChanged = r.logPath !== before.log || hostChanged;
    const process = r.pid !== before.pid || hostChanged;
    const job = r.jobId !== before.job || hostChanged;
    if (process || logChanged || job || wandbChanged) {
      resetObservations(r, { process, logChanged, job, wandb: wandbChanged });
      // A new attempt: the end that wandb still shows is the previous one. A
      // run seen only through wandb has nothing else to tell it apart, so
      // there wandb keeps the last word.
      if (r.pid !== null || r.jobId || r.logPath) r.observeSince = nowIso();
    }
    r.updatedAt = nowIso();
  }

  function blankRun(name: string, threadId: string | null): Run {
    return {
      id: "",
      name,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      threadId,
      command: null,
      host: null,
      jobId: null,
      pid: null,
      logPath: null,
      wandb: null,
      links: [],
      charts: null,
      totalSteps: null,
      stepKey: null,
      progress: null,
      fixedAt: null,
      fixReason: null,
      observeSince: null,
      logBaseline: null,
      logBaselinePending: false,
      status: "preparing",
      statusReason: "not checked yet",
      statusSince: nowIso(),
      warnings: [],
      notifiedAt: null,
      notifyResult: null,
      archived: false,
      observed: emptyObserved(),
      stale: false,
      onFinish: null,
      onCrash: null,
      threadNotify: true,
      events: [],
      pace: null,
    };
  }

  function addRun(f: Fields, threadId: string | null): { run: Run; existing: boolean } {
    const probeRun = blankRun(f.name ?? "run", threadId);
    applyFields(probeRun, f);
    // Re-registering the same wandb run or Slurm job updates it instead.
    const same = runs.find(
      (r) =>
        !r.archived &&
        ((probeRun.wandb && r.wandb && wandbUrl(r.wandb) === wandbUrl(probeRun.wandb)) ||
          (probeRun.jobId && r.jobId === probeRun.jobId && r.host === probeRun.host && r.pid === probeRun.pid)),
    );
    if (same) {
      applyFields(same, f);
      return { run: same, existing: true };
    }
    probeRun.id = randomBytes(4).toString("hex").slice(0, 6);
    runs.push(probeRun);
    return { run: probeRun, existing: false };
  }

  // --- RPC -----------------------------------------------------------------
  bb.rpc.register(rpcContract, {
    snapshot: () => snapshot(),
    history: async ({ id }) => store.history(id),
    refresh: async ({ id }) => {
      void checkNow(id ? [id] : runs.filter((r) => !r.archived && !TERMINAL.has(r.status)).map((r) => r.id), true);
      return snapshot();
    },
    archive: async ({ id, archived }) => {
      const r = find(id);
      if (r) {
        r.archived = archived;
        r.updatedAt = nowIso();
        await save();
      }
      return snapshot();
    },
    remove: async ({ id }) => {
      const r = find(id);
      if (r) {
        runs.splice(runs.indexOf(r), 1);
        store.deleteHistory(r.id);
        await save();
      }
      return snapshot();
    },
  });

  // --- CLI -----------------------------------------------------------------
  const ICON: Record<RunStatus, string> = { preparing: "◌", running: "●", fixed: "↻", finished: "✓", crashed: "✗" };
  function formatRun(r: Run, detail = false): string {
    const where = [r.host, r.jobId ? `job ${r.jobId}` : null, r.pid ? `pid ${r.pid}` : null].filter(Boolean).join(" ");
    const lines = [
      `${ICON[r.status]} ${r.status.padEnd(9)} ${r.id}  ${r.name}${where ? `  (${where})` : ""}${r.archived ? "  [archived]" : ""}`,
    ];
    if (r.statusReason) lines.push(`    ${r.statusReason}`);
    for (const warning of r.warnings) lines.push(`    ! ${warning}`);
    if (!detail) return lines.join("\n");
    const o = r.observed;
    if (r.wandb) lines.push(`    wandb: ${wandbUrl(r.wandb)}${o.wandb ? ` (${o.wandb.state}, step ${o.wandb.lastStep ?? "?"}${o.wandb.stepKey !== "_step" ? ` from ${o.wandb.stepKey}` : ""})` : ""}`);
    const p = r.progress;
    if (p && (p.percent !== null || p.elapsedSec !== null)) {
      const hours = (sec: number | null) => (sec === null ? "?" : `${(sec / 3600).toFixed(1)} h`);
      lines.push(
        `    progress: ${p.percent !== null ? `${p.percent.toFixed(1)}% (step ${p.step}/${p.totalSteps})` : `step ${p.step ?? "?"}`}` +
          ` · elapsed ${hours(p.elapsedSec)}${p.etaSec !== null ? ` · ETA ${hours(p.etaSec)}` : ""}` +
          `${p.limitLeftSec !== null ? ` · Slurm left ${hours(p.limitLeftSec)}` : ""}`,
      );
    }
    if (r.command) lines.push(`    command: ${r.command.slice(0, 400)}`);
    if (r.logPath) lines.push(`    log: ${r.logPath}${o.logAgeSec !== null ? ` (written ${Math.round(o.logAgeSec / 60)} min ago)` : ""}`);
    if (o.slurm) lines.push(`    slurm: ${o.slurm.state} ${o.slurm.elapsed ?? ""}/${o.slurm.timeLimit ?? ""} ${o.slurm.nodes.join(",")}`);
    if (o.gpus.length > 0) {
      const util = o.gpus.map((g) => `${g.utilization ?? "?"}%`).join(" ");
      const used = o.gpus.reduce((sum, g) => sum + (g.memoryUsedMiB ?? 0), 0) / 1024;
      const total = o.gpus.reduce((sum, g) => sum + (g.memoryTotalMiB ?? 0), 0) / 1024;
      lines.push(`    gpus (${o.gpuSource}): ${o.gpus.length}× ${o.gpus[0]!.name} util ${util} mem ${used.toFixed(0)}/${total.toFixed(0)} GiB`);
    }
    if (o.logTail) lines.push(`    last log line: ${o.logTail}`);
    if (o.sshError) lines.push(`    ssh: ${o.sshError}`);
    if (o.wandbError) lines.push(`    wandb error: ${o.wandbError}`);
    lines.push(`    thread: ${r.threadId ?? "none"}${r.threadNotify ? "" : " (event messages off for this run)"}`);
    if (r.onFinish) lines.push(`    on finish: ${r.onFinish}`);
    if (r.onCrash) lines.push(`    on crash: ${r.onCrash}`);
    for (const event of r.events) {
      const times = event.count > 1 ? ` (${event.count} times, last)` : "";
      lines.push(`    event ${event.kind} at ${event.at}${times} — thread: ${event.thread}; telegram: ${event.telegram}`);
    }
    // An end that was announced before events were recorded.
    if (r.notifiedAt && !r.events.some((event) => END_EVENTS.has(event.kind))) lines.push(`    telegram: ${r.notifyResult}`);
    for (const link of r.links) lines.push(`    ${link.label}: ${link.url}`);
    return lines.join("\n");
  }

  const runOptions = {
    name: { type: "string", description: "Short run name shown on the dashboard" },
    host: {
      type: "string",
      description: "SSH alias from ~/.ssh/config where the run lives (login node for Slurm), or 'local'",
    },
    job: { type: "string", aliases: ["job-id", "slurm-job"], description: "Slurm job id (holder allocation or sbatch job)" },
    pid: { type: "integer", min: 1, max: 2 ** 31, description: "Process id of the training process (on the job's node for Slurm, else on --host)" },
    log: {
      type: "string",
      aliases: ["log-file", "logfile"],
      description: "Absolute log path on --host. Scanned for MLWATCH_EXIT=<code>, the wandb URL and errors",
    },
    cmd: { type: "string", aliases: ["command"], description: "The launch command, as shown on the dashboard" },
    wandb: { type: "string", aliases: ["wandb-url"], description: "wandb run URL or <entity>/<project>/<run-id>" },
    charts: {
      type: "string",
      aliases: ["metrics"],
      description: "Charts: comma separates charts, '+' overlays keys, e.g. 'train/loss+val/loss,val/acc'. Default: loss curves",
    },
    "total-steps": {
      type: "integer",
      min: 1,
      max: 2 ** 40,
      aliases: ["max-steps", "total-iters"],
      description: "Total training steps, for the progress bar. Default: from the wandb config or the command (max_steps=, training_iters=, ...)",
    },
    "step-key": {
      type: "string",
      description:
        "wandb history key of the training step. Default: trainer/global_step, global_step, train/global_step, trainer/step, train/step, step, then _step. Empty string: automatic",
    },
    link: { type: "string", repeatable: true, description: "Extra link as label=https://..., repeatable" },
    "on-finish": {
      type: "string",
      aliases: ["on-finished", "then"],
      description: `What the owning agent must do when the run finishes: the next pipeline step agreed with the user, e.g. "run the benchmark matrix and write the results table against the baselines". Sent to the thread with the finish message. Max ${INSTRUCTION_MAX} characters; empty string clears`,
    },
    "on-crash": {
      type: "string",
      aliases: ["on-crashed", "on-fail"],
      description: `What the owning agent must do when the run crashes. Max ${INSTRUCTION_MAX} characters; empty string clears`,
    },
    thread: {
      type: "string",
      aliases: ["thread-id"],
      description: "bb thread (thr_...) that owns the run and gets its event messages. Default: the thread you run this in. Empty string: none",
    },
    "no-thread-notify": { type: "boolean", description: "Send no event messages to the thread for this run; Telegram then gets no stalls either (other events still go)" },
    "thread-notify": { type: "boolean", description: "Send event messages to the thread again (undoes --no-thread-notify)" },
    json: { type: "boolean", description: "Emit JSON" },
  } as const;
  const runConstraints = [{ kind: "at-most-one", options: ["no-thread-notify", "thread-notify"] }] as const;

  const reply = (json: boolean, value: unknown, text: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value) : text });
  const mustFind = (id: string) => {
    const r = find(id);
    if (!r) throw new PluginCliError(`no run ${id}`, { code: "not_found", hint: "Run `bb ml-watch list --all` for ids." });
    return r;
  };

  bb.cli.register(
    defineCli({
      name: "ml-watch",
      summary: "Register ML runs on the ML Watch dashboard and read their health",
      commands: {
        add: cliCommand({
          summary: "Register a run you just launched (prints its id)",
          options: { ...runOptions, name: { ...runOptions.name, required: true } },
          constraints: [{ kind: "at-least-one", options: ["job", "pid", "log", "wandb"] }, ...runConstraints],
          async run({ options }, ctx) {
            const owner = await threadOption(options.thread);
            const { run: r, existing } = addRun(options, owner === undefined ? (ctx.threadId ?? null) : owner);
            // An existing run keeps its thread unless --thread names another.
            if (existing && owner !== undefined) r.threadId = owner;
            await save();
            const quiet = threadOff(r, (await settings.get()).notifyThread);
            const lines = [
              `${existing ? "Updated existing" : "Registered"} run ${r.id} (${r.name}); first check started.`,
              quiet
                ? `No event messages to a thread (${quiet.replace("not sent: ", "")}); Telegram only.`
                : `ML Watch messages thread ${r.threadId} when the run crashes, finishes, stalls or slows down. Do not poll it.`,
              r.onFinish ? null : `No --on-finish yet. Set the next pipeline step: bb ml-watch update ${r.id} --on-finish "..."`,
              `Watch: bb ml-watch show ${r.id}`,
            ];
            void checkNow([r.id], true);
            return reply(options.json, r, lines.filter((line) => line !== null).join("\n"));
          },
        }),
        update: cliCommand({
          summary: "Change fields of a run (e.g. add the wandb URL once known), or set its status by hand",
          positionals: [{ name: "id", description: "Run id", required: true }],
          options: {
            ...runOptions,
            status: {
              type: "enum",
              values: STATUSES,
              description:
                "Set the status by hand; old SSH results are dropped and re-checked. crashed/finished: recorded, no Telegram. 'fixed' after a crash: monitored again like running, and a new crash notifies again",
            },
            reason: { type: "string", description: "Reason shown with --status" },
          },
          constraints: runConstraints,
          async run({ positionals, options }, ctx) {
            const r = mustFind(positionals.id);
            const owner = await threadOption(options.thread);
            applyFields(r, options);
            if (owner !== undefined) r.threadId = owner;
            if (options.status) {
              const reason = options.reason ?? "set by hand";
              const before = r.status;
              setStatus(r, options.status, reason);
              r.stale = false;
              // Earlier observations describe the old attempt.
              resetObservations(r, { process: true, job: true });
              r.observeSince = nowIso();
              if (options.status === "fixed") {
                r.fixedAt = r.observeSince;
                r.fixReason = options.reason ?? null;
              }
              if (!TERMINAL.has(r.status)) {
                r.notifiedAt = null;
                r.notifyResult = null;
              }
              // Recorded, but not sent to Telegram nor to the thread that set it:
              // they know. The owning thread hears of it when another thread set it.
              if (TERMINAL.has(r.status) && (r.status !== before || (r.status === "crashed" && !r.notifiedAt))) {
                await emitEnd(r, ctx.threadId ?? null, true);
              }
            }
            await save();
            // A status set to finished/crashed by hand stays; anything else is checked now.
            if (!options.status || !TERMINAL.has(options.status)) await checkNow([r.id], true);
            return reply(options.json, r, formatRun(r, true));
          },
        }),
        list: cliCommand({
          summary: "List runs with status (active and recent)",
          options: {
            all: { type: "boolean", description: "Include archived runs" },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run({ options }) {
            const list = (await snapshot()).runs.filter((r) => options.all || !r.archived).slice(0, 100);
            const head = lastCycleAt ? `Last check: ${lastCycleAt}${notice ? ` — ${notice}` : ""}` : "Not checked yet.";
            return reply(options.json, list, [head, ...list.map((r) => formatRun(r))].join("\n") || "No runs.");
          },
        }),
        show: cliCommand({
          summary: "Show one run in detail (status reason, GPUs, log tail, links, events sent)",
          positionals: [{ name: "id", description: "Run id (a unique prefix works)", required: true }],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }) {
            const r = mustFind(positionals.id);
            return reply(options.json, r, formatRun(r, true));
          },
        }),
        check: cliCommand({
          summary: "Check runs now (all active runs, or the given ids) and print them",
          positionals: [{ name: "ids", description: "Run ids", variadic: true }],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run({ positionals, options }) {
            const ids = positionals.ids.length > 0 ? positionals.ids.map((id) => mustFind(id).id) : null;
            await checkNow(ids ?? runs.filter((r) => !r.archived && !TERMINAL.has(r.status)).map((r) => r.id), true);
            const list = runs.filter((r) => (ids ? ids.includes(r.id) : !r.archived));
            return reply(options.json, list, list.map((r) => formatRun(r, ids !== null)).join("\n") || "No runs.");
          },
        }),
        archive: cliCommand({
          summary: "Hide a run from the dashboard (kept in `list --all`)",
          positionals: [{ name: "id", description: "Run id", required: true }],
          async run({ positionals }) {
            const r = mustFind(positionals.id);
            r.archived = true;
            await save();
            return { exitCode: 0, stdout: `Archived ${r.id}` };
          },
        }),
        unarchive: cliCommand({
          summary: "Show an archived run on the dashboard again",
          positionals: [{ name: "id", description: "Run id", required: true }],
          async run({ positionals }) {
            const r = mustFind(positionals.id);
            r.archived = false;
            r.updatedAt = nowIso();
            await save();
            return { exitCode: 0, stdout: `Unarchived ${r.id}` };
          },
        }),
        remove: cliCommand({
          summary: "Delete a run and its cached charts",
          positionals: [{ name: "id", description: "Run id", required: true }],
          async run({ positionals }) {
            const r = mustFind(positionals.id);
            runs.splice(runs.indexOf(r), 1);
            store.deleteHistory(r.id);
            await save();
            return { exitCode: 0, stdout: `Removed ${r.id}` };
          },
        }),
        "test-notify": cliCommand({
          summary: "Test notifications: Telegram (no options), a thread (--thread), or print an event message without sending (--dry-run)",
          options: {
            thread: {
              type: "string",
              aliases: ["thread-id"],
              description: "Thread to test (thr_...). Without --dry-run a test line that asks for no action is sent to it",
            },
            "dry-run": { type: "boolean", description: "Print the thread message and the Telegram text of an event; send nothing" },
            run: { type: "string", description: "With --dry-run: the run whose event to print. Default: a sample run" },
            event: { type: "enum", values: EVENTS, description: "With --dry-run: the event to print. Default: finished" },
          },
          constraints: [
            { kind: "requires", option: "run", needs: ["dry-run"] },
            { kind: "requires", option: "event", needs: ["dry-run"] },
          ],
          async run({ options }, ctx) {
            const s = await settings.get();
            const owner = await threadOption(options.thread);
            if (!options["dry-run"]) {
              const result =
                owner === undefined
                  ? await sendTelegram(helperPath(s.telegramHelper), "🧪 ML Watch: test notification")
                  : owner === null
                    ? "failed: --thread needs a thread id"
                    : await tellThread(owner, "[ml-watch] Test message: ML Watch can reach this thread. No action is needed.");
              return { exitCode: /^(failed|not sent)/.test(result) ? 1 : 0, stdout: result };
            }
            const kind = options.event ?? "finished";
            const run: Run = options.run
              ? { ...mustFind(options.run) }
              : {
                  ...blankRun("example-run", ctx.threadId ?? null),
                  id: "000000",
                  progress: { step: 40000, totalSteps: 100000, totalSource: "manual", percent: 40, elapsedSec: 14400, etaSec: 21600, etaSource: "attempt", attemptSec: 3600, limitLeftSec: null, at: nowIso() },
                };
            if (owner !== undefined) run.threadId = owner;
            const detail =
              kind === "crashed"
                ? (run.status === "crashed" && run.statusReason) || "exit code 1: RuntimeError: CUDA out of memory"
                : kind === "finished"
                  ? (run.status === "finished" && run.statusReason) || "exit code 0"
                  : kind === "stalled"
                    ? stallText({ source: run.wandb ? "wandb" : "log", minutes: 45 })
                    : kind === "slow"
                      ? slowText({ recent: 0.4, typical: 1.2, minutes: 35 })
                      : ((run.progress && limitWarning(run.progress)) ?? "ETA 10.0 h exceeds the Slurm time left (6.0 h)");
            // On the copy only: the texts of an end read the status and its reason.
            if (kind === "crashed" || kind === "finished") Object.assign(run, { status: kind, statusReason: detail });
            const skip = channelSkips(run, kind, s, null, false);
            const thread = skip.thread ?? (await threadBlock(run.threadId!)) ?? "would be sent";
            return {
              exitCode: 0,
              stdout: [
                `Dry run of the "${kind}" event of ${options.run ? `run ${run.id}` : "a sample run"}. Nothing is sent.`,
                "",
                `Thread ${run.threadId ?? "(none)"}: ${thread}`,
                eventMessage(run, kind, detail),
                "",
                `Telegram: ${skip.telegram ?? "would be sent"}`,
                telegramMessage(run, kind, detail),
              ].join("\n"),
            };
          },
        }),
      },
    }),
  );
}
