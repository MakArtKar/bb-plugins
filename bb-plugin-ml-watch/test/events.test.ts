import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin, { type Run } from "../server";
import { eventLine, eventMessage, followUp } from "../src/events";
import { emptyObserved, runSchema } from "../src/model";
import { openStore } from "../src/store";

// --- fakes: wandb over fetch, bb threads over the SDK, Telegram over a script ---

type WandbRun = { state: string; step: number | null; runtimeSec?: number; heartbeatAgoMin?: number; totalSteps?: number };
let wandbRuns: Record<string, WandbRun> = {};
let wandbDown = false;
const realPath = process.env.PATH;

beforeEach(() => {
  wandbRuns = {};
  wandbDown = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      if (wandbDown) return new Response("{}", { status: 503 });
      const { query, variables } = JSON.parse(init.body) as { query: string; variables: { r: string } };
      const w = wandbRuns[variables.r];
      const run = query.includes("sampledHistory")
        ? { sampledHistory: [] }
        : w
          ? {
              state: w.state,
              displayName: variables.r,
              heartbeatAt: new Date(Date.now() - (w.heartbeatAgoMin ?? 0) * 60_000).toISOString(),
              host: "node7",
              historyKeys: {
                lastStep: w.step,
                keys: { _runtime: { previousValue: w.runtimeSec ?? null }, "trainer/global_step": { previousValue: w.step } },
              },
              config: w.totalSteps ? JSON.stringify({ trainer: { value: { max_steps: w.totalSteps } } }) : null,
              runInfo: null,
              events: [],
            }
          : null;
      return new Response(JSON.stringify({ data: { project: { run } } }), { status: 200 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  process.env.PATH = realPath;
});

type ThreadState = { archivedAt?: number | null; deletedAt?: number | null };
type Sent = { threadId: string; mode: string; input: Array<{ type: string; text: string; mentions: unknown[] }> };

async function setup(
  options: {
    settings?: Record<string, string | number | boolean>;
    threads?: Record<string, ThreadState>;
    beforeSend?: () => Promise<void>;
    /** The answer of threads.send; default: sent. */
    send?: (request: Sent) => Promise<{ ok: true; delivery: string }>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "mlw-events-"));
  const sentFile = join(dir, "sent.txt");
  const helper = join(dir, "fake_telegram.py");
  writeFileSync(helper, `import sys\nopen(${JSON.stringify(sentFile)}, "a").write(sys.argv[3] + "\\n---\\n")\nprint("Notification sent")\n`);
  const threads: Record<string, ThreadState> = { thr_owner: {}, thr_other: {}, ...options.threads };
  const { bb, harness } = createFakePluginHost({
    pluginId: "ml-watch",
    settings: { telegramHelper: helper, wandbApiKey: "test", ...options.settings },
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          const thread = threads[threadId];
          if (!thread) throw new Error(`thread ${threadId} not found`);
          return { id: threadId, archivedAt: null, deletedAt: null, ...thread };
        },
        send: async (request: Sent) => {
          await options.beforeSend?.();
          return options.send ? options.send(request) : { ok: true, delivery: "sent" };
        },
      },
    },
  });
  await plugin(bb);
  /** Run the CLI as the agent of `threadId` (null: outside any thread). */
  const cli = (argv: string[], threadId: string | null = "thr_owner") => harness.behavior.runCli(argv, threadId ? { threadId } : undefined);
  /** Register a run and wait for its first check. */
  const add = async (argv: string[], threadId: string | null = "thr_owner") => {
    const out = await cli(["add", ...argv], threadId);
    expect(out.stderr).toBe("");
    const id = /run (\w+)/.exec(out.stdout!)![1]!;
    await cli(["check", id]);
    return id;
  };
  const show = async (id: string) => JSON.parse((await cli(["show", id, "--json"])).stdout!) as Run;
  /** Messages sent into threads, in order. */
  const told = () => (harness.sdk.callsTo("threads.send") as Array<[Sent]>).map(([args]) => ({ threadId: args.threadId, text: args.input[0]!.text }));
  /** Telegram messages sent through the helper, in order. */
  const telegrams = () => {
    try {
      return readFileSync(sentFile, "utf8").split("---").map((m) => m.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };
  return { dir, bb, harness, cli, add, show, told, telegrams };
}

const fakeClock = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-09-27T12:00:00Z"));
};
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
const training = (step: number, more: Partial<WandbRun> = {}): WandbRun => ({ state: "running", step, runtimeSec: 3600, ...more });

describe("crashed and finished", () => {
  it("a crash sends one message to the owning thread and one to Telegram, once", async () => {
    const { dir, harness, add, cli, show, told, telegrams } = await setup();
    const log = join(dir, "train.log");
    writeFileSync(log, "starting\n");
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    const id = await add(["--name", "smoke", "--host", "local", "--pid", String(child.pid), "--log", log, "--on-crash", "Resume from the last checkpoint."]);
    expect((await show(id)).status).toBe("running");
    expect(told()).toEqual([]);

    child.kill();
    appendFileSync(log, "Traceback (most recent call last):\nValueError: loss is nan\nMLWATCH_EXIT=1\n");
    await cli(["check", id]);
    await cli(["check", id]);
    await cli(["check"]);

    expect(harness.sdk.callsTo("threads.send")).toEqual([
      [
        {
          threadId: "thr_owner",
          mode: "steer-if-active",
          input: [
            {
              type: "text",
              text: `[ml-watch] smoke (${id}): crashed — exit code 1: ValueError: loss is nan.\nResume from the last checkpoint.`,
              mentions: [],
            },
          ],
        },
      ],
    ]);
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0]).toContain("🚫 ML run crashed: smoke");

    const r = await show(id);
    expect(r.events).toEqual([
      {
        kind: "crashed",
        at: expect.any(String),
        count: 1,
        text: `[ml-watch] smoke (${id}): crashed — exit code 1: ValueError: loss is nan.`,
        thread: "sent",
        telegram: "Notification sent",
      },
    ]);
    const text = (await cli(["show", id])).stdout!;
    expect(text).toContain("thread: thr_owner");
    expect(text).toContain("on crash: Resume from the last checkpoint.");
    expect(text).toMatch(/event crashed at \S+ — thread: sent; telegram: Notification sent/);
  });

  it("goes into a running turn; a turn that refuses it gets the event queued behind it", async () => {
    // 2026-11-21: behind a turn of 89 min, six events came in after the agent had acted on the runs.
    const { add, show, harness } = await setup({
      send: async (request) => {
        if (request.mode === "steer-if-active") throw new Error("Thread is stopping");
        return { ok: true, delivery: "queued" };
      },
    });
    wandbRuns.a = { state: "crashed", step: 50, runtimeSec: 600 };
    const id = await add(["--name", "refused", "--wandb", "me/p/a"]);
    expect((harness.sdk.callsTo("threads.send") as Array<[Sent]>).map(([request]) => request.mode)).toEqual([
      "steer-if-active",
      "queue-if-active",
    ]);
    expect((await show(id)).events[0]).toMatchObject({ kind: "crashed", thread: "queued" });
  });

  it("a finish tells the thread what to do next; Telegram only with notifyFinished", async () => {
    const { add, cli, show, told, telegrams, harness } = await setup();
    wandbRuns.a = training(1900, { totalSteps: 2000 });
    wandbRuns.b = training(1900, { totalSteps: 2000 });
    const a = await add(["--name", "with-plan", "--wandb", "me/p/a", "--on-finish", "Run the benchmark matrix and write the results table against the baselines."]);
    const b = await add(["--name", "no-plan", "--wandb", "me/p/b"], "thr_other");
    wandbRuns.a = { state: "finished", step: 2000, runtimeSec: 7200, totalSteps: 2000 };
    wandbRuns.b = { state: "finished", step: 2000, runtimeSec: 7200, totalSteps: 2000 };
    await cli(["check"]);
    await cli(["check", a, b]);

    expect(told()).toEqual([
      {
        threadId: "thr_owner",
        text: `[ml-watch] with-plan (${a}): finished — wandb: finished; step 2000/2000 (100%); node node7.\nRun the benchmark matrix and write the results table against the baselines.`,
      },
      {
        threadId: "thr_other",
        text: `[ml-watch] no-plan (${b}): finished — wandb: finished; step 2000/2000 (100%); node node7.\nRead \`bb ml-watch show ${b}\` and continue your plan.`,
      },
    ]);
    expect(telegrams()).toEqual([]);
    expect((await show(a)).events[0]).toMatchObject({ kind: "finished", thread: "sent", telegram: "not sent: the notifyFinished setting is off" });

    // With the setting, the finish also goes to Telegram.
    await harness.behavior.setSettings({ notifyFinished: true });
    wandbRuns.c = training(10);
    const c = await add(["--name", "third", "--wandb", "me/p/c"]);
    wandbRuns.c = { state: "finished", step: 20 };
    await cli(["check", c]);
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0]).toContain("✅ ML run finished: third");
    expect(told()).toHaveLength(3);
  });

  it("a new attempt is announced again; the same attempt is not", async () => {
    const { add, cli, show, told, telegrams } = await setup();
    wandbRuns.r = training(100);
    const id = await add(["--name", "retry", "--wandb", "me/p/r"]);
    wandbRuns.r = { state: "crashed", step: 120 };
    await cli(["check", id]);
    // More checks, new fields and a new reason on the crashed run announce nothing.
    await cli(["check", id]);
    await cli(["update", id, "--charts", "train/loss"]);
    await cli(["update", id, "--status", "crashed", "--reason", "OOM in the data loader"]);
    expect(told()).toHaveLength(1);
    expect(telegrams()).toHaveLength(1);

    // Fixed and resumed: a new attempt.
    wandbRuns.r = training(130);
    await cli(["update", id, "--status", "fixed", "--reason", "halved the batch"]);
    expect(await show(id)).toMatchObject({ status: "fixed", events: [] });
    wandbRuns.r = { state: "crashed", step: 150 };
    await cli(["check", id]);
    expect(told()).toHaveLength(2);
    expect(telegrams()).toHaveLength(2);
    expect((await show(id)).events).toHaveLength(1);
  });

  it("a status set by hand never goes to Telegram, and to the thread only when another thread set it", async () => {
    const { add, cli, show, told, telegrams } = await setup();
    wandbRuns.a = training(100);
    wandbRuns.b = training(100);
    const a = await add(["--name", "mine", "--wandb", "me/p/a"]);
    const b = await add(["--name", "theirs", "--wandb", "me/p/b"]);
    // An agent that stops its own run marks it; that is not a crash to report.
    await cli(["update", a, "--status", "crashed", "--reason", "stopped by the agent: moved to Capella"], "thr_owner");
    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);
    expect((await show(a)).events[0]).toMatchObject({
      kind: "crashed",
      thread: "not sent: the status was set from this thread",
      telegram: "not sent: the status was set by hand",
    });
    // The end is closed: later checks announce nothing.
    wandbRuns.a = { state: "crashed", step: 120 };
    await cli(["check", a]);
    await cli(["check"]);
    expect(telegrams()).toEqual([]);

    await cli(["update", b, "--status", "crashed", "--reason", "killed by the user"], "thr_other");
    expect(told()).toEqual([
      { threadId: "thr_owner", text: `[ml-watch] theirs (${b}): crashed — killed by the user; node node7.\nRead \`bb ml-watch show ${b}\` and continue your plan.` },
    ]);
    expect(telegrams()).toEqual([]);
  });

  it("a check and a command that find the same crash at the same time send it once", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { add, cli, told, telegrams, harness } = await setup({ beforeSend: () => gate });
    wandbRuns.r = training(100);
    const id = await add(["--name", "race", "--wandb", "me/p/r"]);
    wandbRuns.r = { state: "crashed", step: 120 };
    // The check has found the crash and waits for the thread message to go out...
    const check = cli(["check", id]);
    await vi.waitFor(() => expect(harness.sdk.callsTo("threads.send")).toHaveLength(1));
    // ...when another thread reports the same crash by hand.
    await cli(["update", id, "--status", "crashed", "--reason", "seen in the log"], "thr_other");
    release();
    await check;
    expect(told()).toHaveLength(1);
    expect(telegrams()).toHaveLength(1);
  });

  it("a resumed run is not reported by the end of its previous attempt in the same wandb run", async () => {
    const { dir, add, cli, show, told, telegrams } = await setup();
    const log = join(dir, "resume.log");
    writeFileSync(log, "copying the environment to the node\n");
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    // The first attempt crashed two hours ago; the new one has not reached wandb yet.
    wandbRuns.r = { state: "crashed", step: 1750, heartbeatAgoMin: 120 };
    const id = await add(["--name", "resume", "--host", "local", "--pid", String(child.pid), "--log", log, "--wandb", "me/p/r"]);
    await cli(["check"]);
    expect(await show(id)).toMatchObject({ status: "preparing", events: [] });
    expect((await show(id)).warnings).toContain('wandb still reports "crashed" from an earlier attempt');
    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);

    // The new attempt resumes the wandb run, then crashes: that crash is reported.
    wandbRuns.r = training(1800);
    await cli(["check", id]);
    expect((await show(id)).status).toBe("running");
    child.kill();
    appendFileSync(log, "torch.OutOfMemoryError: CUDA out of memory\n");
    wandbRuns.r = { state: "crashed", step: 1850 };
    await cli(["check", id]);
    expect((await show(id)).status).toBe("crashed");
    expect(told()).toHaveLength(1);
    expect(telegrams()).toHaveLength(1);
  });

  it("a new --pid starts a new attempt: the old end in wandb is not announced", async () => {
    const { dir, add, cli, show, told, telegrams } = await setup();
    const log = join(dir, "move.log");
    writeFileSync(log, "step 700\n");
    const first = spawn("sleep", ["60"], { stdio: "ignore" });
    const second = spawn("sleep", ["60"], { stdio: "ignore" });
    wandbRuns.r = training(700);
    const id = await add(["--name", "move", "--host", "local", "--pid", String(first.pid), "--log", log, "--wandb", "me/p/r"]);
    expect((await show(id)).status).toBe("running");
    // The agent starts the run on another node, tells ML Watch, then stops the old process.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await cli(["update", id, "--pid", String(second.pid)]);
    first.kill();
    wandbRuns.r = { state: "finished", step: 750, heartbeatAgoMin: 1 };
    await cli(["check", id]);
    expect((await show(id)).status).toBe("preparing");
    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);
    second.kill();
  });

  it("an ended run from before events existed is not announced on a later check", async () => {
    const host = createFakePluginHost({ pluginId: "ml-watch", settings: { wandbApiKey: "test" } });
    wandbRuns.old = { state: "finished", step: 2000 };
    const old = runSchema.parse({
      id: "old001",
      name: "old",
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
      threadId: "thr_owner",
      command: null,
      host: null,
      jobId: null,
      pid: null,
      logPath: null,
      wandb: { entity: "me", project: "p", runId: "old" },
      links: [],
      charts: null,
      status: "finished",
      statusReason: "wandb: finished",
      statusSince: "2026-09-01T00:00:00.000Z",
      warnings: [],
      notifiedAt: null,
      notifyResult: null,
      archived: false,
      observed: emptyObserved(),
    });
    (await openStore(host.bb.storage, () => {})).saveRuns([old]);
    await plugin(host.bb);
    expect((await host.harness.behavior.runCli(["check", "old001"])).stdout).toContain("✓ finished");
    // No SDK stub exists here: any thread call would have thrown.
    expect(host.harness.sdk.calls).toEqual([]);
    expect(JSON.parse((await host.harness.behavior.runCli(["show", "old001", "--json"])).stdout!).events).toEqual([]);
  });
});

describe("when no message is sent", () => {
  /** Register a wandb run, let it crash, and return what was sent. */
  async function crash(options: Parameters<typeof setup>[0], addArgs: string[] = [], threadId = "thr_owner") {
    const ctx = await setup(options);
    wandbRuns.x = training(100);
    const id = await ctx.add(["--name", "x", "--wandb", "me/p/x", ...addArgs], threadId);
    wandbRuns.x = { state: "crashed", step: 120 };
    await ctx.cli(["check", id]);
    return { ...ctx, id, event: (await ctx.show(id)).events[0]! };
  }

  it("an archived thread", async () => {
    const { event, told, telegrams } = await crash({ threads: { thr_owner: { archivedAt: 1_790_000_000_000 } } });
    expect(told()).toEqual([]);
    expect(event.thread).toBe("not sent: thread thr_owner is archived");
    // Telegram does not depend on the thread.
    expect(telegrams()).toHaveLength(1);
  });

  it("a deleted or unknown thread", async () => {
    const deleted = await crash({ threads: { thr_owner: { deletedAt: 1_790_000_000_000 } } });
    expect(deleted.told()).toEqual([]);
    expect(deleted.event.thread).toBe("not sent: thread thr_owner was deleted");
    const unknown = await crash({}, [], "thr_gone");
    expect(unknown.told()).toEqual([]);
    expect(unknown.event.thread).toMatch(/^not sent: thread thr_gone not found/);
    expect(unknown.telegrams()).toHaveLength(1);
  });

  it("--no-thread-notify, and --thread-notify to undo it", async () => {
    const { id, event, told, telegrams, cli } = await crash({}, ["--no-thread-notify"]);
    expect(told()).toEqual([]);
    expect(event.thread).toBe("not sent: thread messages are off for this run");
    expect(telegrams()).toHaveLength(1);

    wandbRuns.x = training(130);
    await cli(["update", id, "--status", "fixed", "--thread-notify"]);
    wandbRuns.x = { state: "crashed", step: 140 };
    await cli(["check", id]);
    expect(told()).toHaveLength(1);
    expect((await cli(["update", id, "--thread-notify", "--no-thread-notify"])).exitCode).not.toBe(0);
  });

  it("the notifyThread setting", async () => {
    const { event, told, telegrams } = await crash({ settings: { notifyThread: false } });
    expect(told()).toEqual([]);
    expect(event.thread).toBe("not sent: the notifyThread setting is off");
    expect(telegrams()).toHaveLength(1);
  });

  it("a run without a thread", async () => {
    const ctx = await setup();
    wandbRuns.x = training(100);
    const id = await ctx.add(["--name", "x", "--wandb", "me/p/x"], null);
    wandbRuns.x = { state: "crashed", step: 120 };
    await ctx.cli(["check", id], null);
    expect(ctx.told()).toEqual([]);
    expect((await ctx.show(id)).events[0]!.thread).toBe("not sent: the run has no owning thread");
    expect(ctx.telegrams()).toHaveLength(1);
  });

  it("an archived run: nothing on any channel, also after it is unarchived", async () => {
    const { add, cli, show, told, telegrams } = await setup();
    wandbRuns.x = training(100, { heartbeatAgoMin: 0 });
    const id = await add(["--name", "x", "--wandb", "me/p/x"]);
    await cli(["archive", id]);
    // A stall of an archived run is not an event at all.
    wandbRuns.x = training(100, { heartbeatAgoMin: 90 });
    await cli(["check", id]);
    expect((await show(id)).events).toEqual([]);
    wandbRuns.x = { state: "crashed", step: 120 };
    await cli(["check", id]);
    await cli(["unarchive", id]);
    await cli(["check", id]);
    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);
    expect(await show(id)).toMatchObject({
      status: "crashed",
      events: [{ kind: "crashed", thread: "not sent: the run is archived", telegram: "not sent: the run is archived" }],
    });
  });
});

describe("stalled, slow and time limit", () => {
  it("stalled: once, again after 2 h while it lasts, and never from an unreachable wandb", async () => {
    fakeClock();
    const { add, cli, show, told, telegrams } = await setup();
    wandbRuns.s = training(500);
    const id = await add(["--name", "quiet", "--wandb", "me/p/s"]);

    // wandb does not answer for an hour: the old heartbeat is not news.
    wandbDown = true;
    advance(60);
    await cli(["check", id]);
    expect((await show(id)).warnings).toEqual(["no wandb heartbeat for 60 min"]);
    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);

    // wandb answers, and the heartbeat really is 45 min old.
    wandbDown = false;
    wandbRuns.s = training(500, { heartbeatAgoMin: 45 });
    await cli(["check", id]);
    expect(told()).toEqual([
      {
        threadId: "thr_owner",
        text: `[ml-watch] quiet (${id}): stalled — no wandb heartbeat for 45 min; step 500; node node7.\nRead \`bb ml-watch show ${id}\` and check that the run is still alive.`,
      },
    ]);
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0]).toBe("⚠️ ML run stalled: quiet\n\nno wandb heartbeat for 45 min\nWhere: node7\nwandb: https://wandb.ai/me/p/runs/s");

    // Still stalled: silent for 2 h, then one more message.
    for (let i = 0; i < 59; i++) {
      advance(2);
      wandbRuns.s = training(500, { heartbeatAgoMin: 45 + (i + 1) * 2 });
      await cli(["check", id]);
    }
    expect(told()).toHaveLength(1);
    advance(2);
    wandbRuns.s = training(500, { heartbeatAgoMin: 165 });
    await cli(["check", id]);
    expect(told()).toHaveLength(2);
    expect(told()[1]!.text).toContain("stalled — no wandb heartbeat for 165 min (notice 2 of 3); step 500; node node7.");
    expect(telegrams()).toHaveLength(2);
    expect((await show(id)).events).toMatchObject([{ kind: "stalled", count: 2 }]);
    expect((await cli(["show", id])).stdout).toMatch(/event stalled at \S+ \(2 times, last\) — thread: sent/);

    // A third and last notice 2 h later; after that the stall stays a warning only.
    advance(121);
    wandbRuns.s = training(500, { heartbeatAgoMin: 286 });
    await cli(["check", id]);
    expect(told()).toHaveLength(3);
    expect(told()[2]!.text).toContain("(notice 3 of 3, the last one)");
    for (let hours = 0; hours < 12; hours += 2) {
      advance(121);
      wandbRuns.s = training(500, { heartbeatAgoMin: 400 + hours * 60 });
      await cli(["check", id]);
    }
    expect(told()).toHaveLength(3);
    expect(telegrams()).toHaveLength(3);
    expect((await show(id)).warnings[0]).toMatch(/^no wandb heartbeat for \d+ min$/);

    // A new attempt (a new wandb run) may stall and be announced at once.
    wandbRuns.s2 = training(10, { heartbeatAgoMin: 50 });
    await cli(["update", id, "--wandb", "me/p/s2"]);
    expect(told()).toHaveLength(4);
    expect(told()[3]!.text).toContain("stalled — no wandb heartbeat for 50 min; step 10; node node7.");
  });

  it("slow: one message when the step rate stays low for slowMinutes", async () => {
    fakeClock();
    const { add, cli, show, told, telegrams } = await setup();
    let step = 1000;
    wandbRuns.w = training(step, { totalSteps: 1_000_000 });
    const id = await add(["--name", "crawl", "--wandb", "me/p/w"]);
    // One step per second for 100 min, then nothing, with a live heartbeat.
    let firedAt: number | null = null;
    for (let minute = 2; minute <= 200; minute += 2) {
      advance(2);
      if (minute <= 100) step += 120;
      wandbRuns.w = training(step, { totalSteps: 1_000_000, runtimeSec: minute * 60 });
      await cli(["check", id]);
      if (firedAt === null && told().length > 0) firedAt = minute;
    }
    expect(firedAt).toBeGreaterThanOrEqual(130);
    expect(firedAt).toBeLessThanOrEqual(140);
    expect(told()).toHaveLength(1);
    expect(told()[0]!.text).toMatch(
      new RegExp(
        `^\\[ml-watch\\] crawl \\(${id}\\): slow — no step progress for 3\\d min \\(typical 1\\.00 steps/s\\); step 7000/1000000 \\(1%\\); node node7\\.\\n` +
          `Read \`bb ml-watch show ${id}\` and find the cause\\. A validation phase longer than the slow limit also looks like this; if that is the case, do nothing\\.$`,
      ),
    );
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0]).toContain("⚠️ ML run is slow: crawl");
    expect((await show(id)).events).toMatchObject([{ kind: "slow", count: 1, thread: "sent", telegram: "Notification sent" }]);
  });

  it("slow: silent for a steady run, for a run past its last step, and when wandb is unreachable", async () => {
    fakeClock();
    const { add, cli, told, telegrams } = await setup();
    let steady = 1000;
    let done = 1000;
    wandbRuns.steady = training(steady, { totalSteps: 1_000_000 });
    wandbRuns.done = training(done, { totalSteps: 7000 });
    const a = await add(["--name", "steady", "--wandb", "me/p/steady"]);
    const b = await add(["--name", "done", "--wandb", "me/p/done"]);
    for (let minute = 2; minute <= 240; minute += 2) {
      advance(2);
      steady += 120;
      // "done" reaches its total after 100 min and then evaluates without steps.
      done = Math.min(7000, done + 120);
      wandbRuns.steady = training(steady, { totalSteps: 1_000_000 });
      wandbRuns.done = training(done, { totalSteps: 7000 });
      // wandb is unreachable between minutes 120 and 180.
      wandbDown = minute >= 120 && minute < 180;
      await cli(["check", a, b]);
    }
    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);
  });

  it("time limit: one message once the run has trained for 30 min", async () => {
    fakeClock();
    // A Slurm job that has run 1 h of its 2 h limit.
    const bin = mkdtempSync(join(tmpdir(), "mlw-slurm-"));
    writeFileSync(join(bin, "squeue"), "#!/bin/sh\necho 'RUNNING|None|node7|01:00:00|02:00:00'\n");
    writeFileSync(join(bin, "scontrol"), "#!/bin/sh\necho node7\n");
    chmodSync(join(bin, "squeue"), 0o755);
    chmodSync(join(bin, "scontrol"), 0o755);
    process.env.PATH = `${bin}${delimiter}${realPath}`;
    const { add, cli, show, told, telegrams } = await setup();

    // 10 min into training the ETA is not trusted yet: a warning, no event.
    wandbRuns.l = training(1000, { runtimeSec: 600 });
    const id = await add(["--name", "long", "--host", "local", "--job", "4242", "--wandb", "me/p/l", "--total-steps", "100000"]);
    expect(await show(id)).toMatchObject({ status: "running", observed: { slurm: { state: "RUNNING", timeLimit: "02:00:00" } } });
    expect((await show(id)).warnings[0]).toMatch(/^ETA \S+ h exceeds the Slurm time left/);
    expect(told()).toEqual([]);

    // 3 steps/s. The attempt's own rate counts from the first step it moved (5 min)
    // and gives the ETA after 10 min of it; the event needs 30 min of it.
    for (let minutes = 5; minutes <= 35; minutes += 5) {
      advance(5);
      wandbRuns.l = training(1000 + minutes * 180, { runtimeSec: 600 + minutes * 60 });
      await cli(["check", id]);
    }
    expect((await show(id)).progress).toMatchObject({ etaSource: "attempt", attemptSec: 1500 });
    expect(told()).toEqual([]);
    advance(5);
    wandbRuns.l = training(8200, { runtimeSec: 3000 });
    await cli(["check", id]);
    expect((await show(id)).progress).toMatchObject({ etaSource: "attempt", attemptSec: 1800 });
    expect(told()).toEqual([
      {
        threadId: "thr_owner",
        text:
          `[ml-watch] long (${id}): will hit the time limit — ETA 8.5 h exceeds the Slurm time left (0.3 h); step 8200/100000 (8%); node node7; job 4242.\n` +
          `Read \`bb ml-watch show ${id}\` and make sure a checkpoint is saved before the time limit; plan the job that continues from it.`,
      },
    ]);
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0]).toContain("⚠️ ML run will hit its time limit: long");
  });

  it("time limit: a resumed run is judged by its own rate, not by the run time of earlier attempts", async () => {
    fakeClock();
    // A holder job with 7 h left.
    const bin = mkdtempSync(join(tmpdir(), "mlw-slurm-"));
    writeFileSync(join(bin, "squeue"), "#!/bin/sh\necho 'RUNNING|None|node7|01:00:00|08:00:00'\n");
    writeFileSync(join(bin, "scontrol"), "#!/bin/sh\necho node7\n");
    chmodSync(join(bin, "squeue"), 0o755);
    chmodSync(join(bin, "scontrol"), 0o755);
    process.env.PATH = `${bin}${delimiter}${realPath}`;
    const { add, cli, show, told, telegrams } = await setup();

    // The first attempt hung for 20 h at step 50. The resumed one loads for
    // 30 min (wandb still shows step 50), then makes 1 step/s.
    wandbRuns.r = training(50, { runtimeSec: 72_000 });
    const id = await add(["--name", "resumed", "--host", "local", "--job", "4243", "--wandb", "me/p/r", "--total-steps", "18747"]);
    for (let minute = 1; minute <= 30; minute++) {
      advance(1);
      await cli(["check", id]);
    }
    for (let minute = 1; minute <= 40; minute++) {
      advance(1);
      wandbRuns.r = training(50 + minute * 60, { runtimeSec: 72_000 + minute * 60 });
      await cli(["check", id]);
    }
    // 4.5 h at 1 step/s; from the first reading it would be 7.9 h, from wandb's run time 300 h.
    const r = await show(id);
    expect(r.progress).toMatchObject({ etaSource: "attempt", step: 2450 });
    expect(r.progress!.etaSec! / 3600).toBeCloseTo(4.5, 0);
    expect(r.progress!.limitLeftSec! / 3600).toBeGreaterThan(5);
    expect(r.warnings).toEqual([]);
    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);
  });

  it("stalled: a silent log counts only after it was seen growing", async () => {
    const { dir, add, cli, show, told, telegrams } = await setup();
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
    // A script that wrote one line and waits for another run: quiet, not stalled.
    const waiterLog = join(dir, "early.log");
    writeFileSync(waiterLog, "[early] waiting for step 3250 of train\n");
    const waiter = await add(["--name", "waiter", "--host", "local", "--pid", String(sleeper.pid), "--log", waiterLog]);
    utimesSync(waiterLog, minutesAgo(45), minutesAgo(45));
    await cli(["check", waiter]);
    await cli(["check", waiter]);
    expect(await show(waiter)).toMatchObject({ status: "running", warnings: [], events: [] });

    // A training log that grew at two checks and then went silent: stalled.
    const trainLog = join(dir, "train.log");
    writeFileSync(trainLog, "step 1\n");
    const train = await add(["--name", "train", "--host", "local", "--pid", String(sleeper.pid), "--log", trainLog]);
    appendFileSync(trainLog, "step 2\n");
    await cli(["check", train]);
    utimesSync(trainLog, minutesAgo(45), minutesAgo(45));
    await cli(["check", train]);
    expect((await show(train)).events).toEqual([]);
    appendFileSync(trainLog, "step 3\n");
    await cli(["check", train]);
    utimesSync(trainLog, minutesAgo(45), minutesAgo(45));
    await cli(["check", train]);
    sleeper.kill();
    expect((await show(train)).warnings).toEqual(["log not written for 45 min"]);
    expect(told().map((m) => m.text)).toEqual([expect.stringContaining(`[ml-watch] train (${train}): stalled — log not written for 45 min`)]);
    expect(telegrams()).toHaveLength(1);
  });

  it("stalled: a run with --no-thread-notify stays out of Telegram, its crash does not", async () => {
    const { add, cli, show, told, telegrams } = await setup();
    // A script that waits for a checkpoint and writes nothing meanwhile.
    wandbRuns.w = training(500, { heartbeatAgoMin: 45 });
    const id = await add(["--name", "waiter", "--wandb", "me/p/w", "--no-thread-notify"]);
    expect((await show(id)).events).toMatchObject([
      { kind: "stalled", thread: "not sent: thread messages are off for this run", telegram: "not sent: thread messages are off for this run" },
    ]);
    wandbRuns.w = { state: "crashed", step: 500 };
    await cli(["check", id]);
    expect(told()).toEqual([]);
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0]).toContain("🚫 ML run crashed: waiter");
  });
});

describe("CLI", () => {
  it("--thread sets and changes the owning thread; unknown threads are refused", async () => {
    const { add, cli, show } = await setup();
    wandbRuns.a = training(1);
    const id = await add(["--name", "a", "--wandb", "me/p/a", "--thread", "thr_other"]);
    expect((await show(id)).threadId).toBe("thr_other");
    // Registering the same run again from another thread keeps the owner.
    await cli(["add", "--name", "a", "--wandb", "me/p/a"], "thr_owner");
    expect((await show(id)).threadId).toBe("thr_other");
    await cli(["update", id, "--thread", "thr_owner"]);
    expect((await show(id)).threadId).toBe("thr_owner");
    await cli(["update", id, "--thread", ""]);
    expect((await show(id)).threadId).toBeNull();

    const bad = await cli(["update", id, "--thread", "thr_nope"]);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain("no thread thr_nope");
    expect((await cli(["add", "--name", "b", "--wandb", "me/p/b", "--thread", "thr_nope"])).exitCode).not.toBe(0);
    expect((await cli(["list", "--json"])).stdout).not.toContain('"name":"b"');
  });

  it("--on-finish and --on-crash are stored, cleared, and limited", async () => {
    const { add, cli, show } = await setup();
    wandbRuns.a = training(1);
    const id = await add(["--name", "a", "--wandb", "me/p/a", "--on-finish", " Evaluate on the test split. ", "--on-crash", "Report the error."]);
    expect(await show(id)).toMatchObject({ onFinish: "Evaluate on the test split.", onCrash: "Report the error." });
    await cli(["update", id, "--on-finish", "Run the benchmark.", "--on-crash", ""]);
    expect(await show(id)).toMatchObject({ onFinish: "Run the benchmark.", onCrash: null });
    const long = await cli(["update", id, "--on-finish", "x".repeat(2001)]);
    expect(long.exitCode).not.toBe(0);
    expect(long.stderr).toContain("the limit is 2000");
    expect((await show(id)).onFinish).toBe("Run the benchmark.");
  });

  it("add says where the events go and asks for --on-finish", async () => {
    const { cli } = await setup();
    wandbRuns.plain = training(1);
    wandbRuns.quiet = training(1);
    const plain = await cli(["add", "--name", "plain", "--wandb", "me/p/plain"]);
    const id = /run (\w+)/.exec(plain.stdout!)![1]!;
    expect(plain.stdout).toBe(
      [
        `Registered run ${id} (plain); first check started.`,
        "ML Watch messages thread thr_owner when the run crashes, finishes, stalls or slows down. Do not poll it.",
        `No --on-finish yet. Set the next pipeline step: bb ml-watch update ${id} --on-finish "..."`,
        `Watch: bb ml-watch show ${id}`,
      ].join("\n"),
    );
    const quiet = await cli(["add", "--name", "quiet", "--wandb", "me/p/quiet", "--no-thread-notify", "--on-finish", "Evaluate."]);
    expect(quiet.stdout).toContain("No event messages to a thread (thread messages are off for this run); Telegram only.");
    expect(quiet.stdout).not.toContain("No --on-finish yet");
    await cli(["check"]);
  });

  it("test-notify --dry-run prints the messages and sends nothing", async () => {
    const { add, cli, told, telegrams, harness } = await setup({ threads: { thr_old: { archivedAt: 1_790_000_000_000 } } });
    const sample = await cli(["test-notify", "--dry-run", "--thread", "thr_other", "--event", "crashed"]);
    expect(sample.exitCode).toBe(0);
    expect(sample.stdout).toBe(
      [
        'Dry run of the "crashed" event of a sample run. Nothing is sent.',
        "",
        "Thread thr_other: would be sent",
        "[ml-watch] example-run (000000): crashed — exit code 1: RuntimeError: CUDA out of memory; step 40000/100000 (40%).",
        "Read `bb ml-watch show 000000` and continue your plan.",
        "",
        "Telegram: would be sent",
        "🚫 ML run crashed: example-run",
        "",
        "Reason: exit code 1: RuntimeError: CUDA out of memory",
      ].join("\n"),
    );

    wandbRuns.a = training(1500, { totalSteps: 2000 });
    const id = await add(["--name", "real", "--wandb", "me/p/a", "--on-finish", "Run the benchmark."]);
    const real = await cli(["test-notify", "--dry-run", "--run", id]);
    expect(real.stdout).toContain(`Dry run of the "finished" event of run ${id}. Nothing is sent.`);
    expect(real.stdout).toContain("Thread thr_owner: would be sent");
    expect(real.stdout).toContain(`[ml-watch] real (${id}): finished — exit code 0; step 1500/2000 (75%); node node7.\nRun the benchmark.`);
    expect(real.stdout).toContain("Telegram: not sent: the notifyFinished setting is off");
    // The dry run says when the thread would not get it.
    expect((await cli(["test-notify", "--dry-run", "--run", id, "--thread", "thr_old"])).stdout).toContain("Thread thr_old: not sent: thread thr_old is archived");
    for (const event of ["stalled", "slow", "limit"]) {
      expect((await cli(["test-notify", "--dry-run", "--run", id, "--event", event])).exitCode).toBe(0);
    }

    expect(told()).toEqual([]);
    expect(telegrams()).toEqual([]);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    // --run and --event are for dry runs only.
    expect((await cli(["test-notify", "--run", id])).exitCode).not.toBe(0);
  });

  it("test-notify --thread sends a test line; without options it tests Telegram", async () => {
    const { cli, told, telegrams } = await setup({ threads: { thr_old: { archivedAt: 1_790_000_000_000 } } });
    const thread = await cli(["test-notify", "--thread", "thr_other"]);
    expect(thread).toMatchObject({ exitCode: 0, stdout: "sent" });
    expect(told()).toEqual([{ threadId: "thr_other", text: "[ml-watch] Test message: ML Watch can reach this thread. No action is needed." }]);
    expect(telegrams()).toEqual([]);
    expect(await cli(["test-notify", "--thread", "thr_old"])).toMatchObject({ exitCode: 1, stdout: "not sent: thread thr_old is archived" });

    expect(await cli(["test-notify"])).toMatchObject({ exitCode: 0, stdout: "Notification sent" });
    expect(telegrams()).toEqual(["🧪 ML Watch: test notification"]);
    expect(told()).toHaveLength(1);
  });
});

describe("event message", () => {
  const run = (patch: Record<string, unknown> = {}) =>
    runSchema.parse({
      id: "ab12cd",
      name: "ldlm-baseline",
      createdAt: "2026-09-27T11:00:00Z",
      updatedAt: "2026-09-27T11:00:00Z",
      threadId: "thr_owner",
      command: null,
      host: "gpu-login",
      jobId: "1234567",
      pid: null,
      logPath: null,
      wandb: null,
      links: [],
      charts: null,
      status: "crashed",
      statusReason: null,
      statusSince: "2026-09-27T11:00:00Z",
      warnings: [],
      notifiedAt: null,
      notifyResult: null,
      archived: false,
      observed: {
        ...emptyObserved(),
        slurm: { state: "FAILED", exitCode: "1:0", reason: null, nodes: ["c1", "c2", "c3", "c4"], elapsed: null, timeLimit: null },
      },
      progress: { step: 40000, totalSteps: 100000, totalSource: "manual", percent: 40, elapsedSec: 1, etaSec: null, limitLeftSec: null, at: "2026-09-27T11:00:00Z" },
      ...patch,
    });

  it("is one line with the key facts, then the next step", () => {
    expect(eventMessage(run(), "crashed", "Slurm: FAILED (exit 1:0): RuntimeError: CUDA out of memory.")).toBe(
      "[ml-watch] ldlm-baseline (ab12cd): crashed — Slurm: FAILED (exit 1:0): RuntimeError: CUDA out of memory; step 40000/100000 (40%); node c1,c2,c3; gpu-login job 1234567.\n" +
        "Read `bb ml-watch show ab12cd` and continue your plan.",
    );
    expect(followUp(run({ onCrash: "Resume from the checkpoint." }), "crashed")).toBe("Resume from the checkpoint.");
    expect(followUp(run({ onFinish: "Evaluate." }), "finished")).toBe("Evaluate.");
    // The run's own texts are for its end only.
    expect(followUp(run({ onFinish: "Evaluate.", onCrash: "Resume." }), "stalled")).toBe("Read `bb ml-watch show ab12cd` and check that the run is still alive.");
  });

  it("stays one bounded line whatever a log line holds", () => {
    const line = eventLine(run({ progress: null, host: "local", jobId: null }), "crashed", `ValueError: bad\n\tshape  ${"x".repeat(2000)}`);
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThanOrEqual(501);
    expect(line.startsWith("[ml-watch] ldlm-baseline (ab12cd): crashed — ValueError: bad shape xxx")).toBe(true);
    expect(eventLine(run({ progress: null }), "finished", "")).toBe("[ml-watch] ldlm-baseline (ab12cd): finished; node c1,c2,c3; gpu-login job 1234567.");
  });
});
