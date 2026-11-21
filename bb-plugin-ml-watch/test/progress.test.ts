import { describe, expect, it } from "vitest";
import { emptyObserved, runSchema } from "../src/model";
import { attemptRate, computeProgress, limitWarning, slurmSeconds, totalFromCommand, totalFromConfig } from "../src/progress";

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
  it("takes the ETA from the attempt's own rate once it has 10 min of readings", () => {
    // wandb: step 1000 after 20 h (a hung first attempt); this attempt: 600 steps in 20 min.
    const pace = (minutes: number, steps: number, stepKey = "_step") => ({
      stepKey,
      first: [NOW - (minutes + 30) * 60_000, 1000 - steps],
      moving: [NOW - minutes * 60_000, 1000 - steps],
      polls: minutes,
      advances: minutes,
      recent: [[NOW, 1000]],
      slowFrom: null,
      typical: null,
    });
    const observed = { wandb: { ...wandb(1000, 72_000), stepKey: "_step" } };
    const p = computeProgress(run({ totalSteps: 10_000, pace: pace(20, 600) }, observed), NOW);
    expect(p).toMatchObject({ etaSource: "attempt", attemptSec: 1200, etaSec: 18_000 });
    // Too short, or another step key: wandb's run time.
    expect(computeProgress(run({ totalSteps: 10_000, pace: pace(5, 150) }, observed), NOW)).toMatchObject({ etaSource: "runtime", etaSec: 648_000 });
    expect(attemptRate(pace(20, 600, "trainer/global_step") as never, "_step")).toBeNull();
    expect(attemptRate({ ...pace(20, 600), moving: null } as never, "_step")).toBeNull();
    expect(attemptRate(pace(20, 0) as never, "_step")).toBeNull();
  });
  it("runs without wandb still get elapsed time", () => {
    const p = computeProgress(run(), NOW);
    expect(p).toMatchObject({ step: null, percent: null, elapsedSec: 3600, etaSec: null });
  });
});
