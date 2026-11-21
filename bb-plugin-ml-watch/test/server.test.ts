import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin, { type Snapshot } from "../server";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mlw-srv-"));
  const sent = join(dir, "sent.txt");
  const helper = join(dir, "fake_telegram.py");
  writeFileSync(
    helper,
    `import sys\nopen(${JSON.stringify(sent)}, "a").write(sys.argv[3] + "\\n---\\n")\nprint("Notification sent")\n`,
  );
  // An unused wandb key keeps the test offline: no run here has a wandb ref.
  const { bb, harness } = createFakePluginHost({
    pluginId: "ml-watch",
    settings: { telegramHelper: helper, wandbApiKey: "test" },
  });
  return { dir, sent, bb, harness };
}

describe("ml-watch server", () => {
  it("registers a local run, detects the crash, and notifies once", async () => {
    const { dir, sent, bb, harness } = setup();
    await plugin(bb);
    const log = join(dir, "train.log");
    writeFileSync(log, "starting\n");
    const child = spawn("sleep", ["60"], { stdio: "ignore" });

    const add = await harness.behavior.runCli([
      "add",
      "--name",
      "smoke",
      "--host",
      "local",
      "--pid",
      String(child.pid),
      "--log",
      log,
      "--cmd",
      "python train.py",
    ]);
    expect(add.exitCode).toBe(0);
    const id = /run (\w+)/.exec(add.stdout!)![1]!;

    let check = await harness.behavior.runCli(["check", id]);
    expect(check.stdout).toContain("● running");

    child.kill();
    appendFileSync(log, "Traceback (most recent call last):\nValueError: loss is nan\nMLWATCH_EXIT=1\n");
    check = await harness.behavior.runCli(["check", id]);
    expect(check.stdout).toContain("✗ crashed");
    expect(check.stdout).toContain("exit code 1: ValueError: loss is nan");
    expect(check.stdout).toContain("telegram: Notification sent");

    await harness.behavior.runCli(["check", id]);
    const messages = readFileSync(sent, "utf8").split("---").filter((m) => m.trim());
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("🚫 ML run crashed: smoke");

    const snap = (await harness.behavior.callRpc("snapshot", null)) as Snapshot;
    expect(snap.runs[0]).toMatchObject({ id, status: "crashed", command: "python train.py" });
  });

  it("re-registering the same job updates it; validation errors are clear", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    const bad = await harness.behavior.runCli(["add", "--name", "x", "--job", "123"]);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain("--host");
    const noSource = await harness.behavior.runCli(["add", "--name", "x"]);
    expect(noSource.exitCode).not.toBe(0);

    const a = await harness.behavior.runCli(["add", "--name", "one", "--host", "nohost-xyz", "--job", "123"]);
    const b = await harness.behavior.runCli(["add", "--name", "two", "--host", "nohost-xyz", "--job", "123", "--wandb", "me/p/r1"]);
    expect(b.stdout).toContain("Updated existing");
    const list = await harness.behavior.runCli(["list", "--json"]);
    const runs = JSON.parse(list.stdout!) as Array<{ name: string; wandb: unknown }>;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ name: "two", wandb: { entity: "me", project: "p", runId: "r1" } });
    expect(a.exitCode).toBe(0);
  });

  it("a crash set by hand is recorded, not sent to Telegram", async () => {
    const { sent, bb, harness } = setup();
    await plugin(bb);
    const add = await harness.behavior.runCli(["add", "--name", "m", "--wandb", "me/p/zz"]);
    const id = /run (\w+)/.exec(add.stdout!)![1]!;
    const upd = await harness.behavior.runCli(["update", id, "--status", "crashed", "--reason", "NaN loss"]);
    expect(upd.stdout).toContain("✗ crashed");
    expect(existsSync(sent)).toBe(false);
    expect(upd.stdout).toContain("telegram: not sent: the status was set by hand");
  });
});
