import { describe, expect, it } from "vitest";
import { emptyObserved, runSchema } from "../src/model";
import { computeProgress, limitWarning, slurmSeconds, totalFromCommand, totalFromConfig } from "../src/progress";

const NOW = Date.parse("2026-09-27T12:00:00Z");
const run = (patch: Record<string, unknown> = {}, observed: Record<string, unknown> = {}) =>
  runSchema.parse({
    id: "r",
    name: "r",
    createdAt: "2026-09-27T11:00:00Z",
    updatedAt: "2026-09-27T11:00:00Z",
    threadId: null,
    command: null,
    host: null,
    jobId: null,
    pid: null,
    logPath: null,
    wandb: null,
    links: [],
    charts: null,
    status: "running",
    statusReason: null,
    statusSince: "2026-09-27T11:00:00Z",
    warnings: [],
    notifiedAt: null,
    notifyResult: null,
    archived: false,
    observed: { ...emptyObserved(), ...observed },
    ...patch,
  });
const wandb = (lastStep: number, runtimeSec: number, configTotalSteps: number | null = null) => ({
  state: "running",
  displayName: null,
  heartbeatAt: null,
  lastStep,
  host: null,
  gpuName: null,
  gpuCount: null,
  command: null,
  metricKeys: [],
  runtimeSec,
  configTotalSteps,
});

describe("progress", () => {
  it("finds the total in commands and configs", () => {
    expect(totalFromCommand("python train.py training.training.training_iters=100000 x.save_freq=5000")).toBe(100000);
    expect(totalFromCommand("python train.py --max-steps 2000")).toBe(2000);
    expect(totalFromCommand("python train.py --max_steps=300 --lr 3")).toBe(300);
    expect(totalFromCommand("python train.py --steps_per_epoch 10")).toBeNull();
    expect(totalFromConfig({ trainer: { value: { max_steps: 5000 } }, _wandb: { value: { m: [] } } })).toBe(5000);
    expect(totalFromConfig({ _wandb: { value: {} } })).toBeNull();
  });
  it("parses Slurm durations", () => {
    expect(slurmSeconds("1-17:56:11")).toBe(86400 + 17 * 3600 + 56 * 60 + 11);
    expect(slurmSeconds("05:30")).toBe(330);
    expect(slurmSeconds("UNLIMITED")).toBeNull();
  });
  it("computes percent and ETA from wandb runtime", () => {
    const p = computeProgress(
      run({ command: "python t.py training_iters=100000" }, { wandb: wandb(10000, 3600) }),
      NOW,
    );
    expect(p).toMatchObject({ step: 10000, totalSteps: 100000, totalSource: "command", percent: 10, elapsedSec: 3600, etaSec: 32400 });
  });
  it("manual total wins; warns when ETA exceeds the Slurm limit", () => {
    const p = computeProgress(
      run(
        { totalSteps: 20000, jobId: "1" },
        {
          wandb: wandb(10000, 3600, 50000),
          slurm: { state: "RUNNING", exitCode: null, reason: null, nodes: [], elapsed: "01:00:00", timeLimit: "01:30:00" },
          sshCheckedAt: "2026-09-27T12:00:00Z",
        },
      ),
      NOW,
    );
    expect(p).toMatchObject({ totalSteps: 20000, totalSource: "manual", percent: 50, etaSec: 3600, limitLeftSec: 1800 });
    expect(limitWarning(p)).toBe("ETA 1.0 h exceeds the Slurm time left (0.5 h)");
  });
  it("runs without wandb still get elapsed time", () => {
    const p = computeProgress(run(), NOW);
    expect(p).toMatchObject({ step: null, percent: null, elapsedSec: 3600, etaSec: null });
  });
});
