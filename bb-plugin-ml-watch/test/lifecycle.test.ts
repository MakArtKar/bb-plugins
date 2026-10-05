import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin, { type Run } from "../server";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mlw-life-"));
  const sent = join(dir, "sent.txt");
  const helper = join(dir, "fake_telegram.py");
  writeFileSync(helper, `import sys\nopen(${JSON.stringify(sent)}, "a").write(sys.argv[3] + "\\n---\\n")\nprint("Notification sent")\n`);
  const { bb, harness } = createFakePluginHost({ pluginId: "ml-watch", settings: { telegramHelper: helper, wandbApiKey: "test" } });
  const messages = () => {
    try {
      return readFileSync(sent, "utf8").split("---").filter((m) => m.trim());
    } catch {
      return [];
    }
  };
  const show = async (id: string) => JSON.parse((await harness.behavior.runCli(["show", id, "--json"])).stdout!) as Run;
  return { dir, bb, harness, messages, show };
}

/** Fake wandb GraphQL: run "old" crashed an hour ago, run "new" is running now. */
function mockWandb() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      const { query, variables } = JSON.parse(init.body) as { query: string; variables: { r: string } };
      const old = variables.r === "old";
      const run = query.includes("sampledHistory")
        ? { sampledHistory: [] }
        : {
            state: old ? "crashed" : "running",
            displayName: variables.r,
            heartbeatAt: new Date(Date.now() - (old ? 3600_000 : 5_000)).toISOString(),
            host: old ? "node-old" : "node-new",
            historyKeys: { lastStep: old ? 100 : 70600, keys: {} },
            config: null,
            runInfo: null,
            events: [],
          };
      return new Response(JSON.stringify({ data: { project: { run } } }), { status: 200 });
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fixed status and stale observations", () => {
  it("crash → fixed with a new pid in the same log → monitored again → crash notifies again", async () => {
    const { dir, bb, harness, messages, show } = setup();
    await plugin(bb);
    const log = join(dir, "train.log");
    writeFileSync(log, "start\n");
    const first = spawn("sleep", ["60"], { stdio: "ignore" });
    const add = await harness.behavior.runCli(["add", "--name", "r", "--host", "local", "--pid", String(first.pid), "--log", log]);
    const id = /run (\w+)/.exec(add.stdout!)![1]!;

    first.kill();
    appendFileSync(log, "torch.distributed.elastic.multiprocessing.errors.ChildFailedError: boom\nMLWATCH_EXIT=1\n");
    await harness.behavior.runCli(["check", id]);
    expect((await show(id)).status).toBe("crashed");
    expect(messages()).toHaveLength(1);

    // Resumed in the same log; the old marker and error must not count.
    const second = spawn("sleep", ["60"], { stdio: "ignore" });
    appendFileSync(log, "resuming from checkpoint\n");
    const upd = await harness.behavior.runCli(["update", id, "--pid", String(second.pid), "--status", "fixed", "--reason", "restarted from ckpt"]);
    expect(upd.exitCode).toBe(0);
    let r = await show(id);
    expect(r.status).toBe("fixed");
    expect(r.statusReason).toBe("running · fixed: restarted from ckpt");
    expect(r.observed.logError).toBeNull();
    expect(r.observed.exitMarker).toBeNull();

    await harness.behavior.runCli(["check", id]);
    expect((await show(id)).status).toBe("fixed");

    second.kill();
    appendFileSync(log, "RuntimeError: CUDA out of memory\nMLWATCH_EXIT=2\n");
    await harness.behavior.runCli(["check", id]);
    r = await show(id);
    expect(r.status).toBe("crashed");
    expect(r.statusReason).toBe("exit code 2: RuntimeError: CUDA out of memory");
    expect(messages()).toHaveLength(2);
  });

  it("a new --wandb drops the old wandb data; check and unarchive work on archived runs", async () => {
    mockWandb();
    const { bb, harness, show } = setup();
    await plugin(bb);
    const add = await harness.behavior.runCli(["add", "--name", "w", "--wandb", "me/p/new"]);
    const id = /run (\w+)/.exec(add.stdout!)![1]!;
    await harness.behavior.runCli(["check", id]);
    expect((await show(id)).observed.wandb).toMatchObject({ state: "running", lastStep: 70600 });

    await harness.behavior.runCli(["archive", id]);
    const list = JSON.parse((await harness.behavior.runCli(["list", "--json"])).stdout!) as Run[];
    expect(list.find((r) => r.id === id)).toBeUndefined();

    // Pointing the archived entry at the old run refreshes it at once.
    await harness.behavior.runCli(["update", id, "--wandb", "me/p/old"]);
    let r = await show(id);
    expect(r.observed.wandb).toMatchObject({ state: "crashed", lastStep: 100, host: "node-old" });
    expect(r.status).toBe("crashed");

    // A hand-written reason on an ended run survives explicit checks.
    await harness.behavior.runCli(["update", id, "--status", "crashed", "--reason", "fd leak; resumed as e5f129"]);
    await harness.behavior.runCli(["check", id]);
    r = await show(id);
    expect(r.observed.wandb?.host).toBe("node-old");
    expect(r).toMatchObject({ status: "crashed", statusReason: "fd leak; resumed as e5f129" });

    expect((await harness.behavior.runCli(["unarchive", id])).stdout).toBe(`Unarchived ${id}`);
    expect((await show(id)).archived).toBe(false);
  });

  it("fixed on the same crashed wandb run ignores the stale wandb verdict", async () => {
    mockWandb();
    const { bb, harness, show } = setup();
    await plugin(bb);
    const add = await harness.behavior.runCli(["add", "--name", "w", "--wandb", "me/p/old"]);
    const id = /run (\w+)/.exec(add.stdout!)![1]!;
    await harness.behavior.runCli(["check", id]);
    expect((await show(id)).status).toBe("crashed");
    await harness.behavior.runCli(["update", id, "--status", "fixed", "--reason", "resumed"]);
    const r = await show(id);
    expect(r.status).toBe("fixed");
    expect(r.warnings[0]).toMatch(/from before the status was set by hand/);
  });
});
