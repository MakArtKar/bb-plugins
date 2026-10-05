// wandb GraphQL client. One HTTPS request per run and poll gives the run
// state, heartbeat, command, node, and GPU use (from the system-metrics
// stream), so wandb runs need no SSH at all.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Chart, Gpu, WandbObservation, WandbRef } from "./model";
import { totalFromConfig } from "./progress";

export type WandbClient = {
  fetchRun(ref: WandbRef, stepKey?: string | null): Promise<{ observation: WandbObservation; gpus: Gpu[]; gpusAt: string | null }>;
  fetchCharts(ref: WandbRef, groups: string[][], stepKey: string): Promise<Chart[]>;
};

/** API key: explicit setting, then WANDB_API_KEY, then ~/.netrc. */
export async function findApiKey(apiUrl: string, explicit: string): Promise<string | null> {
  if (explicit.trim() !== "") return explicit.trim();
  if (process.env.WANDB_API_KEY) return process.env.WANDB_API_KEY;
  const host = new URL(apiUrl).host;
  let text: string;
  try {
    text = await readFile(join(homedir(), ".netrc"), "utf8");
  } catch {
    return null;
  }
  const tokens = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "machine" || tokens[i + 1] !== host) continue;
    for (let j = i + 2; j < tokens.length && tokens[j] !== "machine"; j++) {
      if (tokens[j] === "password") return tokens[j + 1] ?? null;
    }
  }
  return null;
}

const RUN_QUERY = `query MlWatchRun($e: String!, $p: String!, $r: String!) {
  project(name: $p, entityName: $e) {
    run(name: $r) {
      state displayName heartbeatAt host historyKeys config
      runInfo { gpu gpuCount program args }
      events(samples: 200)
    }
  }
}`;

const HISTORY_QUERY = `query MlWatchHistory($e: String!, $p: String!, $r: String!, $specs: [JSONString!]!) {
  project(name: $p, entityName: $e) { run(name: $r) { sampledHistory(specs: $specs) } }
}`;

type RunNode = {
  state: string;
  displayName: string | null;
  heartbeatAt: string | null;
  host: string | null;
  historyKeys: { lastStep?: number; keys?: Record<string, { previousValue?: unknown }> } | string | null;
  config: string | null;
  runInfo: { gpu: string | null; gpuCount: number | null; program: string | null; args: string[] | null } | null;
  events: string[] | null;
};

/**
 * History keys that hold the training step, by priority. Loggers that call
 * wandb.log without a step (Lightning's WandbLogger) log several rows per
 * training step, so wandb's `_step` counts log calls, not training steps.
 */
export const STEP_KEYS = ["trainer/global_step", "global_step", "train/global_step", "trainer/step", "train/step", "step"];

/** The step key: an override present in the history, else the first known key, else `_step`. */
export function pickStepKey(keys: string[], override: string | null | undefined): string {
  if (override && keys.includes(override)) return override;
  return STEP_KEYS.find((key) => keys.includes(key)) ?? "_step";
}

/** Keys worth charting: no wandb internals, no system metrics. */
export const metricKeysOf = (keys: string[]) =>
  keys.filter((key) => !key.startsWith("_") && !key.startsWith("system/") && !key.startsWith("system."));

/** Latest system sample → per-GPU utilization and memory. */
export function gpusFromEvents(events: string[], node: string, gpuName: string): { gpus: Gpu[]; at: string | null } {
  let latest: Record<string, number> | null = null;
  for (const raw of events) {
    try {
      const event = JSON.parse(raw) as Record<string, number>;
      if (latest === null || (event._timestamp ?? 0) > (latest._timestamp ?? 0)) latest = event;
    } catch {
      // Skip malformed samples.
    }
  }
  if (latest === null) return { gpus: [], at: null };
  const gpus: Gpu[] = [];
  for (let index = 0; `system.gpu.${index}.gpu` in latest; index++) {
    const util = latest[`system.gpu.${index}.gpu`];
    const bytes = latest[`system.gpu.${index}.memoryAllocatedBytes`];
    const percent = latest[`system.gpu.${index}.memoryAllocated`];
    const usedMiB = typeof bytes === "number" ? bytes / 2 ** 20 : null;
    gpus.push({
      node,
      index,
      name: gpuName,
      utilization: typeof util === "number" ? Math.round(util) : null,
      memoryUsedMiB: usedMiB,
      memoryTotalMiB: usedMiB !== null && typeof percent === "number" && percent > 0 ? usedMiB / (percent / 100) : null,
    });
  }
  const ts = latest._timestamp;
  return { gpus, at: typeof ts === "number" ? new Date(ts * 1000).toISOString() : null };
}

/**
 * Default charts when the agent named none: loss curves, with train and
 * validation variants of the same loss overlaid in one chart.
 */
export function autoCharts(metricKeys: string[]): string[][] {
  const split = /(^|[/_\-.])(train|training|val|valid|validation|eval|test)(?=$|[/_\-.])/i;
  const groups = new Map<string, string[]>();
  for (const key of metricKeys.filter((key) => /loss/i.test(key))) {
    const base = key.replace(split, "$1").replace(/^[/_\-.]+|[/_\-.]+$/g, "").replace(/[/_\-.]{2,}/g, "/");
    groups.set(base, [...(groups.get(base) ?? []), key]);
  }
  // Train/val pairs first, then total/plain losses.
  return [...groups.values()]
    .sort((a, b) => b.length - a.length || Number(/total|^loss$/i.test(b[0]!)) - Number(/total|^loss$/i.test(a[0]!)))
    .slice(0, 6)
    .map((group) => group.sort((a, b) => Number(/val|eval|test/i.test(a)) - Number(/val|eval|test/i.test(b))));
}

export function createWandbClient(apiUrl: string, apiKey: string): WandbClient {
  async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await fetch(`${apiUrl.replace(/\/$/, "")}/graphql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from(`api:${apiKey}`).toString("base64")}`,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`wandb API HTTP ${response.status}`);
    const body = (await response.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (body.errors?.length) throw new Error(`wandb API: ${body.errors[0]!.message}`);
    return body.data as T;
  }
  const vars = (ref: WandbRef) => ({ e: ref.entity, p: ref.project, r: ref.runId });

  return {
    async fetchRun(ref, stepOverride) {
      const data = await graphql<{ project: { run: RunNode | null } | null }>(RUN_QUERY, vars(ref));
      const run = data.project?.run;
      if (!run) throw new Error(`run ${ref.entity}/${ref.project}/${ref.runId} not found (yet)`);
      const history = typeof run.historyKeys === "string" ? JSON.parse(run.historyKeys) : run.historyKeys;
      const info = run.runInfo;
      const command = info?.program ? ["python", info.program, ...(info.args ?? [])].join(" ") : null;
      const node = run.host ?? "wandb";
      const runtime = history?.keys?._runtime?.previousValue;
      const historyKeys = Object.keys(history?.keys ?? {});
      const stepKey = pickStepKey(historyKeys, stepOverride);
      const stepValue = stepKey === "_step" ? history?.lastStep : history?.keys?.[stepKey]?.previousValue;
      let config: unknown = null;
      try {
        config = run.config ? JSON.parse(run.config) : null;
      } catch {
        // An unreadable config only loses the total-steps hint.
      }
      const { gpus, at } = gpusFromEvents(run.events ?? [], node, info?.gpu ?? "GPU");
      return {
        observation: {
          state: run.state,
          displayName: run.displayName,
          heartbeatAt: run.heartbeatAt ? new Date(run.heartbeatAt.endsWith("Z") ? run.heartbeatAt : `${run.heartbeatAt}Z`).toISOString() : null,
          lastStep: typeof stepValue === "number" && Number.isFinite(stepValue) ? stepValue : null,
          stepKey,
          host: run.host,
          gpuName: info?.gpu ?? null,
          gpuCount: info?.gpuCount ?? null,
          command,
          metricKeys: metricKeysOf(historyKeys.filter((key) => !STEP_KEYS.includes(key))).sort(),
          runtimeSec: typeof runtime === "number" ? runtime : null,
          configTotalSteps: totalFromConfig(config),
        },
        gpus,
        gpusAt: at,
      };
    },

    async fetchCharts(ref, groups, stepKey) {
      const keys = [...new Set(groups.flat())];
      if (keys.length === 0) return [];
      // One spec per key: metrics logged at different steps (train vs val)
      // must not filter each other out. The x axis is the training step.
      const fetchSeries = async (xKey: string) => {
        const specs = keys.map((key) => JSON.stringify({ keys: [xKey, key], samples: 500 }));
        const data = await graphql<{ project: { run: { sampledHistory: Array<Array<Record<string, number>>> } | null } | null }>(
          HISTORY_QUERY,
          { ...vars(ref), specs },
        );
        const sampled = data.project?.run?.sampledHistory ?? [];
        const byKey = new Map<string, Array<[number, number]>>();
        keys.forEach((key, i) => {
          const rows = sampled[i] ?? [];
          byKey.set(
            key,
            rows
              .filter((row) => typeof row[key] === "number" && Number.isFinite(row[key]) && typeof row[xKey] === "number")
              .map((row): [number, number] => [row[xKey]!, row[key]!])
              .sort((a, b) => a[0] - b[0]),
          );
        });
        return byKey;
      };
      let byKey = await fetchSeries(stepKey);
      // A step key missing from the metric rows: fall back to wandb's own step.
      if (stepKey !== "_step" && [...byKey.values()].every((points) => points.length === 0)) byKey = await fetchSeries("_step");
      return groups.map((group) => ({
        title: group.length === 1 ? group[0]! : commonTitle(group),
        series: group.map((key) => ({ key, points: byKey.get(key) ?? [] })),
      }));
    },
  };
}

/** "train/loss" + "val/loss" → "loss"; falls back to the joined keys. */
function commonTitle(keys: string[]): string {
  const parts = keys.map((key) => key.split(/[/]/));
  const last = parts.map((p) => p[p.length - 1]);
  if (last.every((part) => part === last[0])) return last[0]!;
  const first = parts.map((p) => p[0]);
  if (first.every((part) => part === first[0])) return first[0]!;
  return keys.join(" · ");
}
