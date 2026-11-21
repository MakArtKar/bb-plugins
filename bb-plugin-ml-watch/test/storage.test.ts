import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin, { type History, type Run, type Snapshot } from "../server";
import { boundRun, emptyObserved, runSchema } from "../src/model";
import { openStore } from "../src/store";

const KV_LIMIT = 256 * 1024;

/** A run as version 0.1.0 stored it (no fields added later), about `bytes` large. */
function legacyRun(index: number, bytes = 0, patch: Record<string, unknown> = {}) {
  const id = `r${String(index).padStart(5, "0")}`;
  const metricKeys = Array.from({ length: Math.ceil(bytes / 64) }, (_, k) => `train/metric_${String(k).padStart(4, "0")}_${"x".repeat(40)}`);
  return {
    id,
    name: `run-${index}`,
    createdAt: new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString(),
    updatedAt: "2026-09-27T11:00:00.000Z",
    threadId: `thr_${index}`,
    command: `python train.py seed=${index}`,
    host: null,
    jobId: null,
    pid: null,
    logPath: null,
    wandb: { entity: "me", project: "p", runId: id },
    links: [{ label: "paper", url: `https://example.com/${index}` }],
    charts: [["train/loss", "val/loss"]],
    status: "finished",
    statusReason: "wandb: finished",
    statusSince: "2026-09-27T11:00:00.000Z",
    warnings: [],
    notifiedAt: null,
    notifyResult: null,
    archived: index % 2 === 1,
    observed: {
      ...emptyObserved(),
      wandb: {
        state: "finished",
        displayName: `run-${index}`,
        heartbeatAt: "2026-09-27T11:00:00.000Z",
        lastStep: 1000 + index,
        stepKey: "trainer/global_step",
        host: "node1",
        gpuName: "A100",
        gpuCount: 1,
        command: null,
        metricKeys,
        runtimeSec: 3600,
        configTotalSteps: 2000,
      },
    },
    ...patch,
  };
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function host() {
  // The wandb key and the fetch stub keep the tests offline.
  return createFakePluginHost({ pluginId: "ml-watch", settings: { wandbApiKey: "test" } });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("run storage", () => {
  it("keeps working when the runs outgrow one 256 KB KV value", async () => {
    const { bb, harness } = host();
    // Just under the limit, as on the server before the CLI broke.
    const legacy = Array.from({ length: 50 }, (_, i) => legacyRun(i, 4000));
    expect(size(legacy)).toBeGreaterThan(KV_LIMIT * 0.9);
    expect(size(legacy)).toBeLessThan(KV_LIMIT);
    await bb.storage.kv.set("runs", legacy);
    await plugin(bb);

    // Version 0.1.0 failed here: `kv value for "runs" is ... bytes; the limit is 262144`.
    for (let i = 0; i < 30; i++) {
      const add = await harness.behavior.runCli(["add", "--name", `new-${i}`, "--wandb", `me/p/new${i}`, "--cmd", "x".repeat(3000)]);
      expect(add.stderr).toBe("");
      expect(add.exitCode).toBe(0);
    }
    const snap = (await harness.behavior.callRpc("snapshot", null)) as Snapshot;
    expect(snap.runs).toHaveLength(80);
    expect(size(snap.runs)).toBeGreaterThan(KV_LIMIT);
    expect((await harness.behavior.runCli(["archive", "r00000"])).exitCode).toBe(0);
  });

  it("moves the 0.1.0 KV store into the database on start and loses nothing", async () => {
    const { bb, harness } = host();
    const legacy = Array.from({ length: 20 }, (_, i) => legacyRun(i, 500));
    const broken = { id: "broken", name: 42 };
    const history: History = { fetchedAt: "2026-09-27T11:00:00.000Z", charts: [{ title: "loss", series: [{ key: "train/loss", points: [[1, 2.5], [2, 2.25]] }] }] };
    await bb.storage.kv.set("runs", [...legacy, broken]);
    await bb.storage.kv.set("history:r00003", history);
    await bb.storage.kv.set("lastCycleAt", "2026-09-27T11:00:00.000Z");
    await plugin(bb);

    const snap = (await harness.behavior.callRpc("snapshot", null)) as Snapshot;
    expect(snap.runs).toHaveLength(20);
    for (const run of legacy) expect(snap.runs.find((r) => r.id === run.id)).toMatchObject(run);
    expect(await harness.behavior.callRpc("history", { id: "r00003" })).toEqual(history);
    expect(await harness.behavior.callRpc("history", { id: "r00004" })).toBeNull();
    // The old values are gone; what could not be read is kept, not dropped.
    expect(await bb.storage.kv.get("runs")).toBeUndefined();
    expect(await bb.storage.kv.list("history:")).toEqual([]);
    expect(await bb.storage.kv.get("runs.rejected")).toEqual([broken]);
    expect(await bb.storage.kv.get("lastCycleAt")).toBe("2026-09-27T11:00:00.000Z");

    // The runs are in the database, not in memory: they survive a reload, with later changes.
    await harness.behavior.runCli(["update", "r00005", "--name", "renamed"]);
    await harness.behavior.runCli(["remove", "r00006"]);
    const reloaded = await harness.lifecycle.reload(plugin);
    const after = (await reloaded.harness.behavior.callRpc("snapshot", null)) as Snapshot;
    expect(after.runs).toHaveLength(19);
    expect(after.runs.find((r) => r.id === "r00005")?.name).toBe("renamed");
    expect(after.runs.find((r) => r.id === "r00006")).toBeUndefined();

    // A leftover KV list (a migration interrupted before its delete) adds what is missing and overwrites nothing.
    await reloaded.bb.storage.kv.set("runs", [legacyRun(5, 500), legacyRun(99, 500)]);
    const again = await reloaded.harness.lifecycle.reload(plugin);
    const merged = (await again.harness.behavior.callRpc("snapshot", null)) as Snapshot;
    expect(merged.runs).toHaveLength(20);
    expect(merged.runs.find((r) => r.id === "r00005")?.name).toBe("renamed");
    expect(merged.runs.find((r) => r.id === "r00099")?.name).toBe("run-99");
    expect(await again.bb.storage.kv.get("runs")).toBeUndefined();
  });

  it("does not announce an end found in out-of-date state from the old store", async () => {
    // wandb: "gone" crashed while the old store could not save, "alive" still trains.
    const state: Record<string, string> = { gone: "crashed", alive: "running" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const { query, variables } = JSON.parse(init.body) as { query: string; variables: { r: string } };
        const run = query.includes("sampledHistory")
          ? { sampledHistory: [] }
          : {
              state: state[variables.r],
              displayName: variables.r,
              heartbeatAt: new Date().toISOString(),
              host: "node1",
              historyKeys: { lastStep: 500, keys: {} },
              config: null,
              runInfo: null,
              events: [],
            };
        return new Response(JSON.stringify({ data: { project: { run } } }), { status: 200 });
      }),
    );
    const dir = mkdtempSync(join(tmpdir(), "mlw-store-"));
    const sent = join(dir, "sent.txt");
    const helper = join(dir, "fake_telegram.py");
    writeFileSync(helper, `import sys\nopen(${JSON.stringify(sent)}, "a").write(sys.argv[3] + "\\n---\\n")\nprint("Notification sent")\n`);
    const messages = () => {
      try {
        return readFileSync(sent, "utf8").split("---").filter((m) => m.trim());
      } catch {
        return [];
      }
    };
    const { bb, harness } = createFakePluginHost({ pluginId: "ml-watch", settings: { telegramHelper: helper, wandbApiKey: "test" } });
    const stored = (index: number, runId: string) =>
      legacyRun(index, 0, { status: "running", statusReason: null, archived: false, wandb: { entity: "me", project: "p", runId } });
    await bb.storage.kv.set("runs", [stored(1, "gone"), stored(2, "alive")]);
    await plugin(bb);
    const show = async (id: string) => JSON.parse((await harness.behavior.runCli(["show", id, "--json"])).stdout!) as Run;
    expect((await show("r00001")).stale).toBe(true);

    await harness.behavior.runCli(["check"]);
    expect(await show("r00001")).toMatchObject({ status: "crashed", stale: false, notifyResult: expect.stringContaining("not sent") });
    expect(await show("r00002")).toMatchObject({ status: "running", stale: false });
    expect(messages()).toHaveLength(0);

    // Seen alive after the move, so its crash is news.
    state.alive = "crashed";
    await harness.behavior.runCli(["check"]);
    expect(await show("r00002")).toMatchObject({ status: "crashed", notifyResult: "Notification sent" });
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("ML run crashed: run-2");
  });

  it("holds many runs and writes only the rows that changed", async () => {
    const { bb, harness } = host();
    const many = Array.from({ length: 1500 }, (_, i) => runSchema.parse(legacyRun(i, 3000, { archived: false })));
    // 17 times what one KV value can hold.
    expect(size(many)).toBeGreaterThan(KV_LIMIT * 17);
    (await openStore(bb.storage, () => {})).saveRuns(many);
    await plugin(bb);
    expect(((await harness.behavior.callRpc("snapshot", null)) as Snapshot).runs).toHaveLength(1500);

    const rows = () =>
      new Map((bb.storage.database().prepare("SELECT id, data FROM runs").all() as Array<{ id: string; data: string }>).map((row) => [row.id, row.data]));
    const before = rows();
    expect((await harness.behavior.runCli(["update", "r01234", "--name", "renamed"])).exitCode).toBe(0);
    expect((await harness.behavior.runCli(["remove", "r00007"])).exitCode).toBe(0);
    const after = rows();
    expect(after.size).toBe(1499);
    expect([...after].filter(([id, data]) => before.get(id) !== data).map(([id]) => id)).toEqual(["r01234"]);
    expect(Math.max(...[...after.values()].map((data) => Buffer.byteLength(data)))).toBeLessThan(8 * 1024);

    const reloaded = await harness.lifecycle.reload(plugin);
    const show = await reloaded.harness.behavior.runCli(["show", "r01234", "--json"]);
    expect(JSON.parse(show.stdout!)).toMatchObject({ id: "r01234", name: "renamed" });
  });

  it("bounds what one run can store", () => {
    const long = "é\"".repeat(5000);
    const run = runSchema.parse(
      legacyRun(1, 0, {
        name: long,
        command: long,
        logPath: long,
        statusReason: long,
        warnings: Array.from({ length: 50 }, () => long),
        links: Array.from({ length: 50 }, (_, i) => ({ label: `${i}${long}`, url: long })),
        charts: Array.from({ length: 50 }, () => [long, ...Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(200, "é"))]),
      }),
    );
    Object.assign(run.observed, {
      logTail: long,
      logError: long,
      sshError: long,
      wandbError: long,
      gpus: Array.from({ length: 500 }, (_, index) => ({ node: long, index, name: long, utilization: 1, memoryUsedMiB: 1, memoryTotalMiB: 2 })),
      slurm: { state: long, exitCode: null, reason: long, nodes: Array.from({ length: 100 }, () => long), elapsed: null, timeLimit: null },
    });
    Object.assign(run.observed.wandb!, {
      command: long,
      displayName: long,
      metricKeys: [long, ...Array.from({ length: 5000 }, (_, i) => `${i}`.padEnd(200, "é"))],
    });
    expect(size(run)).toBeGreaterThan(5_000_000);
    boundRun(run);
    expect(size(run)).toBeLessThan(200 * 1024);
    expect(runSchema.safeParse(run).success).toBe(true);
    expect(run.observed.logTail).toHaveLength(300);
    // Metric and chart keys are names: kept whole or dropped, never cut.
    expect(run.observed.wandb!.metricKeys).toHaveLength(100);
    expect(run.observed.wandb!.metricKeys[0]).toBe("0".padEnd(200, "é"));
    expect(run.charts).toHaveLength(12);
    expect(run.charts![0]).toHaveLength(8);
    // A real run is not touched.
    const real = runSchema.parse(legacyRun(2, 3000));
    expect(boundRun(structuredClone(real))).toEqual(real);
  });
});
