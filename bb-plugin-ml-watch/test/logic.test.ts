import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emptyObserved, parseCharts, parseWandbRef, type Observed } from "../src/model";
import { parseNode, parseProbe, probeScript } from "../src/probe";
import { resolveStatus } from "../src/status";
import { autoCharts, gpusFromEvents, pickStepKey } from "../src/wandb";

const NOW = Date.parse("2026-09-27T12:00:00Z");
const resolve = (patch: Partial<Observed>, opts: { wandb?: boolean; slurm?: boolean; pid?: boolean; since?: string } = {}) =>
  resolveStatus({
    observed: { ...emptyObserved(), ...patch },
    hasWandb: opts.wandb ?? false,
    hasSlurm: opts.slurm ?? false,
    hasPid: opts.pid ?? false,
    now: NOW,
    stallMinutes: 30,
    since: opts.since ? Date.parse(opts.since) : null,
  });
const slurm = (state: string, exitCode: string | null = null) => ({
  state,
  exitCode,
  reason: null,
  nodes: [],
  elapsed: null,
  timeLimit: null,
});
const wandb = (state: string, lastStep: number | null = 100, heartbeatAt = "2026-09-27T11:59:00.000Z") => ({
  state,
  displayName: null,
  heartbeatAt,
  lastStep,
  host: null,
  gpuName: null,
  gpuCount: null,
  command: null,
  metricKeys: [],
});

describe("resolveStatus", () => {
  it("queued Slurm job is preparing", () => {
    expect(resolve({ slurm: slurm("PENDING") }, { slurm: true }).status).toBe("preparing");
  });
  it("running Slurm job without wandb is running", () => {
    expect(resolve({ slurm: slurm("RUNNING") }, { slurm: true }).status).toBe("running");
  });
  it("wandb run without metrics yet is preparing", () => {
    expect(resolve({ slurm: slurm("RUNNING"), wandb: wandb("running", null) }, { slurm: true, wandb: true }).status).toBe(
      "preparing",
    );
  });
  it("wandb run with metrics is running", () => {
    expect(resolve({ wandb: wandb("running") }, { wandb: true })).toEqual({ status: "running", reason: null, warnings: [], stall: null });
  });
  it("wandb crashed wins and carries the log error", () => {
    const r = resolve({ wandb: wandb("crashed"), logError: "torch.OutOfMemoryError: CUDA out of memory" }, { wandb: true });
    expect(r.status).toBe("crashed");
    expect(r.reason).toContain("CUDA out of memory");
  });
  it("Slurm failure states are crashes", () => {
    for (const state of ["FAILED", "TIMEOUT", "OUT_OF_MEMORY", "NODE_FAIL", "CANCELLED by 123"]) {
      expect(resolve({ slurm: slurm(state, "1:0") }, { slurm: true }).status).toBe("crashed");
    }
    expect(resolve({ slurm: slurm("COMPLETED", "0:0") }, { slurm: true }).status).toBe("finished");
  });
  it("exit marker decides first", () => {
    expect(resolve({ exitMarker: 0, slurm: slurm("RUNNING") }, { slurm: true }).status).toBe("finished");
    expect(resolve({ exitMarker: 137, wandb: wandb("running") }, { wandb: true }).status).toBe("crashed");
  });
  it("a dead process: crashed with a log error, finished without", () => {
    expect(resolve({ pidAlive: false, logError: "ValueError: bad" }, { pid: true }).status).toBe("crashed");
    expect(resolve({ pidAlive: false }, { pid: true }).status).toBe("finished");
  });
  it("a dead process with wandb still running waits for wandb", () => {
    const r = resolve({ pidAlive: false, wandb: wandb("running") }, { pid: true, wandb: true });
    expect(r.status).toBe("running");
    expect(r.warnings[0]).toMatch(/process is gone/);
  });
  it("warns on a stale heartbeat and idle GPUs", () => {
    const r = resolve(
      {
        wandb: wandb("running", 10, "2026-09-27T11:00:00.000Z"),
        gpus: [{ node: "n", index: 0, name: "A100", utilization: 0, memoryUsedMiB: 1, memoryTotalMiB: 2 }],
        gpusAt: "2026-09-27T11:58:00.000Z",
      },
      { wandb: true },
    );
    expect(r.status).toBe("running");
    expect(r.warnings).toEqual(["no wandb heartbeat for 60 min", "all GPUs idle (<5% utilization)"]);
    expect(r.stall).toEqual({ source: "wandb", minutes: 60 });
  });
  it("a wandb end from before the attempt is not its end", () => {
    // The previous attempt crashed at 10:00; this one was registered at 11:50 and has not reached wandb yet.
    const old = wandb("crashed", 1750, "2026-09-27T10:00:00.000Z");
    const since = "2026-09-27T11:50:00.000Z";
    const alive = { pidAlive: true, pidAt: "2026-09-27T11:59:00.000Z", slurm: slurm("RUNNING") };
    const r = resolve({ ...alive, wandb: old }, { wandb: true, pid: true, slurm: true, since });
    expect(r).toMatchObject({ status: "preparing", reason: "waiting for the wandb run" });
    expect(r.warnings).toEqual(['wandb still reports "crashed" from an earlier attempt']);
    expect(resolve({ ...alive, wandb: { ...old, state: "finished" } }, { wandb: true, pid: true, slurm: true, since }).status).toBe("preparing");
    // Once this attempt ends in wandb, that end counts.
    const now = wandb("crashed", 1800, "2026-09-27T11:58:00.000Z");
    expect(resolve({ ...alive, pidAlive: false, wandb: now }, { wandb: true, pid: true, slurm: true, since }).status).toBe("crashed");
    // The other evidence still decides: a cancelled job, an exit marker.
    expect(resolve({ ...alive, slurm: slurm("CANCELLED by 1", "0:0"), wandb: old }, { wandb: true, pid: true, slurm: true, since })).toMatchObject({
      status: "crashed",
      reason: "Slurm: CANCELLED",
    });
    expect(resolve({ ...alive, exitMarker: 1, wandb: old }, { wandb: true, pid: true, slurm: true, since }).status).toBe("crashed");
  });
  it("a wandb end is not the end while the process was seen alive after it", () => {
    // An older process of the run (stopped by the agent) or a lost connection ended the wandb run at 11:50.
    const ended = wandb("crashed", 900, "2026-09-27T11:50:00.000Z");
    const r = resolve({ pidAlive: true, pidAt: "2026-09-27T11:55:00.000Z", wandb: ended }, { wandb: true, pid: true });
    expect(r.status).toBe("preparing");
    expect(r.warnings).toEqual(['wandb reports "crashed", but the process was alive after the last wandb heartbeat']);
    // A reading from before the last heartbeat says nothing about the end: the crash counts.
    expect(resolve({ pidAlive: true, pidAt: "2026-09-27T11:45:00.000Z", wandb: ended }, { wandb: true, pid: true }).status).toBe("crashed");
    expect(resolve({ pidAlive: false, pidAt: "2026-09-27T11:55:00.000Z", wandb: ended }, { wandb: true, pid: true }).status).toBe("crashed");
  });
  it("reports a stall only for a live run", () => {
    // A silent log of a run without wandb is a stall, once the log was seen growing.
    const writing = { since: null, checks: 2 };
    const live = resolve({ slurm: slurm("RUNNING"), logAgeSec: 45 * 60, logGrowth: writing }, { slurm: true });
    expect(live).toMatchObject({ status: "running", stall: { source: "log", minutes: 45 }, warnings: ["log not written for 45 min"] });
    expect(resolve({ slurm: slurm("RUNNING"), logAgeSec: 20 * 60, logGrowth: writing }, { slurm: true }).stall).toBeNull();
    // The same old log under a queued job or an ended run is not.
    expect(resolve({ slurm: slurm("PENDING"), logAgeSec: 45 * 60, logGrowth: writing }, { slurm: true }).stall).toBeNull();
    expect(resolve({ exitMarker: 1, logAgeSec: 45 * 60, logGrowth: writing }).stall).toBeNull();
    expect(resolve({ wandb: wandb("crashed", 10, "2026-09-27T10:00:00.000Z") }, { wandb: true }).stall).toBeNull();
  });
  it("a log that was not seen growing in this attempt is quiet, not stalled", () => {
    // 2026-11-28: a script waiting for step 3250 of another run wrote one line
    // and nothing for 31 min, and Telegram got "ML run stalled".
    const quiet = (logGrowth: Observed["logGrowth"], since?: string) =>
      resolve({ slurm: slurm("RUNNING"), logAgeSec: 45 * 60, logGrowth }, { slurm: true, since });
    expect(quiet(null)).toMatchObject({ status: "running", stall: null, warnings: [] });
    expect(quiet({ since: null, checks: 1 }).stall).toBeNull();
    // Growth counted for an earlier attempt does not count for this one.
    expect(quiet({ since: "2026-09-27T09:00:00.000Z", checks: 5 }, "2026-09-27T11:00:00.000Z").stall).toBeNull();
    expect(quiet({ since: "2026-09-27T11:00:00.000Z", checks: 2 }, "2026-09-27T11:00:00.000Z").stall).toEqual({ source: "log", minutes: 45 });
  });
});

describe("parsers", () => {
  it("ignores an old idle GPU snapshot", () => {
    const r = resolve(
      {
        wandb: wandb("running"),
        gpus: [{ node: "n", index: 0, name: "A100", utilization: 0, memoryUsedMiB: 0, memoryTotalMiB: 2 }],
        gpusAt: "2026-09-27T11:00:00.000Z",
      },
      { wandb: true },
    );
    expect(r.warnings).toEqual([]);
  });
  it("parses wandb references", () => {
    expect(parseWandbRef("https://wandb.ai/me/proj/runs/abc123?nw=1")).toEqual({ entity: "me", project: "proj", runId: "abc123" });
    expect(parseWandbRef("me/proj/abc123")).toEqual({ entity: "me", project: "proj", runId: "abc123" });
    expect(parseWandbRef("nonsense")).toBeNull();
  });
  it("parses chart specs", () => {
    expect(parseCharts("train/loss+val/loss, val/acc")).toEqual([["train/loss", "val/loss"], ["val/acc"]]);
  });
  it("groups train and val losses", () => {
    expect(autoCharts(["train/loss", "val/loss", "val/acc", "Total_loss/train", "lr"])).toEqual([
      ["train/loss", "val/loss"],
      ["Total_loss/train"],
    ]);
  });
  it("reads GPUs from the latest wandb system event", () => {
    const events = [
      JSON.stringify({ _timestamp: 1, "system.gpu.0.gpu": 10 }),
      JSON.stringify({
        _timestamp: 2,
        "system.gpu.0.gpu": 98,
        "system.gpu.0.memoryAllocatedBytes": 20 * 2 ** 30,
        "system.gpu.0.memoryAllocated": 50,
      }),
    ];
    const { gpus } = gpusFromEvents(events, "i8011", "A100");
    expect(gpus).toEqual([{ node: "i8011", index: 0, name: "A100", utilization: 98, memoryUsedMiB: 20480, memoryTotalMiB: 40960 }]);
  });
  it("picks the training step key", () => {
    const lightning = ["_step", "_runtime", "epoch", "trainer/global_step", "train/loss"];
    expect(pickStepKey(lightning, null)).toBe("trainer/global_step");
    expect(pickStepKey(["_step", "global_step", "step"], null)).toBe("global_step");
    expect(pickStepKey(["_step", "train/loss"], null)).toBe("_step");
    expect(pickStepKey(lightning, "epoch")).toBe("epoch");
    // An override missing from the history falls back to the automatic choice.
    expect(pickStepKey(lightning, "missing/key")).toBe("trainer/global_step");
  });
  it("parses node output", () => {
    const { gpus, alive } = parseNode("n1", "GPUCSV\t0, NVIDIA H100, 95, 1000, 80000\nALIVE\t42\n");
    expect(gpus[0]).toMatchObject({ node: "n1", index: 0, utilization: 95 });
    expect([...alive]).toEqual([42]);
  });
});

describe("probe.sh (run locally)", () => {
  const probe = readFileSync(join(__dirname, "..", "probe.sh"), "utf8");
  it("reads a log and a process", () => {
    const dir = mkdtempSync(join(tmpdir(), "mlw-"));
    const log = join(dir, "run.log");
    writeFileSync(
      log,
      [
        "wandb: 🚀 View run at https://wandb.ai/me/proj/runs/zz9",
        "step 10 loss 1.0\r step 20 loss 0.9",
        "Traceback (most recent call last):",
        "RuntimeError: CUDA out of memory. Tried to allocate 2 GiB",
        "MLWATCH_EXIT=1",
        "",
      ].join("\n"),
    );
    const script = probeScript(probe, [
      { id: "a", jobId: null, pid: process.pid, logPath: log },
      { id: "b", jobId: null, pid: 999999, logPath: join(dir, "missing.log") },
    ]);
    const out = spawnSync("bash", ["-s"], { input: script, encoding: "utf8" });
    const results = parseProbe(out.stdout);
    expect(results.get("a")).toMatchObject({
      pidAlive: true,
      exitMarker: 1,
      wandbUrl: "https://wandb.ai/me/proj/runs/zz9",
      logError: "RuntimeError: CUDA out of memory. Tried to allocate 2 GiB",
      logTail: "MLWATCH_EXIT=1",
    });
    expect(results.get("a")!.logAgeSec).toBeLessThan(5);
    expect(results.get("b")).toMatchObject({ pidAlive: false, error: expect.stringContaining("log file not found") });
  });
});
