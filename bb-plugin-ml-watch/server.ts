// bb-plugin-ml-watch — a dashboard of ML runs that agents register with
// `bb ml-watch add`, and a script-only health monitor for them.
//
// No agent is involved after registration, so monitoring costs no tokens:
// - wandb runs: one GraphQL request per poll gives state, heartbeat, command,
//   node, GPU use and metric history (no SSH);
// - Slurm jobs, plain processes and log files: probe.sh over one multiplexed
//   SSH connection per host, only while wandb cannot answer (queued jobs,
//   runs without wandb, the reason of a crash);
// - a crash sends one Telegram message through the shared send-telegram helper.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  emptyObserved,
  historySchema,
  parseCharts,
  parseWandbRef,
  runSchema,
  STATUSES,
  TERMINAL,
  wandbUrl,
  type Gpu,
  type History,
  type Run,
  type RunStatus,
} from "./src/model";
import { crashMessage, finishMessage, helperPath, sendTelegram } from "./src/notify";
import { nodeCommand, parseNode, parseProbe, probeScript, type ProbeResult } from "./src/probe";
import { blockedReason, lastLines, PENALTY, PENALTY_MS, resolveTarget, runOnHost, runOnNode } from "./src/ssh";
import { computeProgress, limitWarning } from "./src/progress";
import { resolveStatus } from "./src/status";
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
      label: "Stall warning after (min)",
      description: "Warn when a running run has no wandb heartbeat or log write for this long.",
      default: 30,
    },
    nodeGpuProbe: {
      type: "boolean",
      label: "Read GPUs on compute nodes",
      description: "For Slurm runs without wandb GPU data, ssh to the job's nodes for nvidia-smi.",
      default: true,
    },
    notifyFinished: {
      type: "boolean",
      label: "Also notify when a run finishes",
      description: "Crashes are always sent to Telegram.",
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
    if (result.pidAlive !== undefined) o.pidAlive = result.pidAlive;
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
      o.exitMarker = null;
      o.logError = null;
      o.logTail = null;
      o.logAgeSec = null;
      o.logSize = null;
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
        if (r.pid !== null && errors.length === 0) r.observed.pidAlive = alive;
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
    if (r.status !== status) r.statusSince = nowIso();
    r.status = status;
    r.statusReason = reason;
  }

  async function notify(r: Run) {
    const s = await settings.get();
    const message = r.status === "crashed" ? crashMessage(r) : s.notifyFinished && r.status === "finished" ? finishMessage(r) : null;
    if (r.stale) {
      // The end of a run whose stored state was out of date: it may be days old.
      r.stale = false;
      if (message && !r.notifiedAt) {
        r.notifiedAt = nowIso();
        r.notifyResult = "not sent: the run ended while its stored state was out of date";
        bb.log.info(`not notified ${r.id} (${r.status}): stale state from the old store`);
      }
      return;
    }
    if (!message || r.notifiedAt) return;
    r.notifiedAt = nowIso();
    r.notifyResult = await sendTelegram(helperPath(s.telegramHelper), message);
    bb.log.info(`notified ${r.id} (${r.status}): ${r.notifyResult}`);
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
          // The log error line of a crash, for its notification; a stale end sends none.
          ((wb === "crashed" || wb === "failed" || wb === "killed") && !r.notifiedAt && !r.stale);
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

      // 3. Status, then notifications.
      for (const r of active) {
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
        const overLimit = r.status === "running" || r.status === "fixed" ? limitWarning(r.progress) : null;
        r.warnings = TERMINAL.has(r.status) ? [] : overLimit ? [...resolved.warnings, overLimit] : resolved.warnings;
        r.updatedAt = nowIso();
        if (TERMINAL.has(r.status)) await notify(r);
        else if (r.stale && (checkedNow(r.observed.wandbCheckedAt, r.observed.wandbError) || checkedNow(r.observed.sshCheckedAt, r.observed.sshError))) {
          r.stale = false; // seen alive: its end is news again
        }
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
  };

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
    }
    r.updatedAt = nowIso();
  }

  function addRun(f: Fields, threadId: string | null): { run: Run; existing: boolean } {
    const probeRun: Run = {
      id: "",
      name: f.name ?? "run",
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
    };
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
    if (r.notifiedAt) lines.push(`    telegram: ${r.notifyResult}`);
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
    json: { type: "boolean", description: "Emit JSON" },
  } as const;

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
          constraints: [{ kind: "at-least-one", options: ["job", "pid", "log", "wandb"] }],
          async run({ options }, ctx) {
            const { run: r, existing } = addRun(options, ctx.threadId ?? null);
            await save();
            void checkNow([r.id], true);
            return reply(
              options.json,
              r,
              `${existing ? "Updated existing" : "Registered"} run ${r.id} (${r.name}); first check started.\n` +
                `Watch: bb ml-watch show ${r.id}`,
            );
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
                "Set the status by hand; old SSH results are dropped and re-checked. 'fixed' after a crash: monitored again like running, and a new crash notifies again",
            },
            reason: { type: "string", description: "Reason shown with --status" },
          },
          async run({ positionals, options }) {
            const r = mustFind(positionals.id);
            applyFields(r, options);
            if (options.status) {
              const reason = options.reason ?? "set by hand";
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
              if (TERMINAL.has(r.status)) await notify(r);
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
          summary: "Show one run in detail (status reason, GPUs, log tail, links)",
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
          summary: "Send a test Telegram message through the configured helper",
          async run() {
            const result = await sendTelegram(helperPath((await settings.get()).telegramHelper), "🧪 ML Watch: test notification");
            return { exitCode: result.startsWith("failed") ? 1 : 0, stdout: result };
          },
        }),
      },
    }),
  );
}
