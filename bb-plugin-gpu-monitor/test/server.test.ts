// The plugin end to end against a fake `ssh` on PATH (fixture files instead of
// connections), a fake Telegram helper and a fake bb SDK: nothing leaves this
// machine and no thread gets a message.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin, { type BoardView, type Snapshot } from "../server";
import type { BoardNode } from "../src/board";

const FAKE_SSH = `#!/usr/bin/env bash
# Fake ssh: answers from files in $FAKE_SSH_DIR instead of connecting.
last="\${@: -1}"
for arg in "$@"; do
  if [ "$arg" = "-G" ]; then
    echo "hostname login.\${last%%-*}.test"
    echo "user \${last}"
    exit 0
  fi
done
cat >/dev/null
target="\${@: -2:1}"
if [ "$last" = "bash -s" ]; then file="$FAKE_SSH_DIR/$target.collect"; else file="$FAKE_SSH_DIR/node-$target.out"; fi
echo "$target" >>"$FAKE_SSH_DIR/calls.log"
# An account with a <alias>.denied file: the server refuses its key.
if [ "$last" = "bash -s" ] && [ -f "$FAKE_SSH_DIR/$target.denied" ]; then
  echo "$target@login: Permission denied (publickey,gssapi-keyex,gssapi-with-mic)." >&2
  exit 255
fi
# A node with an exec-<node> directory runs the real node command here, with
# the nvidia-smi of that directory first on PATH.
if [ "$last" != "bash -s" ] && [ -d "$FAKE_SSH_DIR/exec-$target" ]; then
  PATH="$FAKE_SSH_DIR/exec-$target:$PATH" exec bash -c "$last"
fi
if [ -f "$file" ]; then cat "$file"; exit 0; fi
echo "ssh: connect to host $target port 22: Network is unreachable" >&2
exit 255
`;

const PATH = process.env.PATH ?? "";
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of disposers.splice(0)) await dispose();
});

type Sent = { threadId: string; text: string };

function setup(settings: Record<string, string | number | boolean> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gpumon-srv-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "ssh"), FAKE_SSH);
  chmodSync(join(dir, "bin", "ssh"), 0o755);
  process.env.PATH = `${join(dir, "bin")}:${PATH}`;
  process.env.FAKE_SSH_DIR = dir;

  const helperDir = join(dir, "agents", "clis", "send-telegram", "send_telegram");
  mkdirSync(helperDir, { recursive: true });
  const telegramLog = join(dir, "telegram.txt");
  writeFileSync(
    join(helperDir, "cli.py"),
    `import sys\nopen(${JSON.stringify(telegramLog)}, "a").write(sys.argv[3] + "\\n---\\n")\nprint("Notification sent")\n`,
  );
  process.env.AGENTS_HOME = join(dir, "agents");

  writeFileSync(
    join(dir, "config"),
    ["alpha-egor", "alpha-ivan"].map((alias) => `Host ${alias}\n  HostName login.alpha.test\n  # gpu-monitor\n`).join("\n"),
  );

  const sent: Sent[] = [];
  let failSends = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "gpu-monitor",
    settings: { sshConfigPath: join(dir, "config"), idleConfirmMinutes: 0, ...settings },
    sdk: {
      threads: {
        send: async (args) => {
          if (failSends > 0) {
            failSends -= 1;
            throw new Error("thread is gone");
          }
          const first = args.input[0];
          sent.push({ threadId: args.threadId, text: first?.type === "text" ? first.text : "" });
          return {};
        },
        get: async ({ threadId }) => {
          if (threadId === "thr_missing") throw new Error("not found");
          return makeThreadResponse({ id: threadId, title: `Title of ${threadId}` });
        },
      },
    },
  });
  disposers.push(() => harness.lifecycle.dispose());
  disposers.push(async () => rmSync(dir, { recursive: true, force: true }));

  /** The account's queue on the login node: one single-node holder job per node. */
  const collect = (alias: string, jobs: Array<{ id: string; name: string; node: string; left?: string }>) =>
    writeFileSync(
      join(dir, `${alias}.collect`),
      [
        "MODE\tcluster",
        ...jobs.map((job) =>
          ["JOB", job.id, "RUNNING", job.name, "alpha", "1", job.node, "1-21:28:34", "7-00:00:00", job.left ?? "5-02:31:26", "2026-11-11T09:23:25", "2026-11-18T09:23:25", "None", "gres/gpu:8", "/home/u/hold.sh", "/home/u"].join("\t"),
        ),
        ...jobs.map((job) => `NODES\t${job.id}\t${job.node} `),
        "",
      ].join("\n"),
    );
  /** What a compute node answers: GPU rows, the mount check and the GPU process list. */
  const node = (name: string, spec: { gpus?: number; apps?: string[]; smiText?: string } = {}) =>
    writeFileSync(
      join(dir, `node-${name}.out`),
      [
        "SMIBEGIN",
        ...(spec.smiText ? [spec.smiText] : []),
        ...Array.from({ length: spec.gpus ?? 8 }, (_, index) => `${index}, NVIDIA A100-SXM4-40GB, ${spec.apps?.length ? 97 : 0}, ${spec.apps?.length ? 30000 : 4}, 40960`),
        "SMI\t0",
        `MNT\t${name}\t/data/horse\tlustre\tok\t3\t100 200\t/data/horse`,
        ...(spec.apps ?? []),
        "GPUAPPS\tok",
        "",
      ].join("\n"),
    );
  const training = (job: string) => `GPUAPP\t4242\talpha-egor\t1\t30000\t${job}\tpython train.py --config dflash.yaml`;

  const cli = (argv: string[], threadId?: string) => harness.behavior.runCli(argv, threadId ? { threadId } : {});
  const board = async () => JSON.parse((await cli(["nodes", "--json"])).stdout).nodes as BoardNode[];
  const telegram = () =>
    existsSync(telegramLog) ? readFileSync(telegramLog, "utf8").split("\n---\n").filter((message) => message.trim()) : [];

  // Two holders of one account: i8015 idle, i8037 training.
  collect("alpha-egor", [
    { id: "2390711", name: "a7r101", node: "i8015" },
    { id: "2390712", name: "a7r102", node: "i8037" },
  ]);
  collect("alpha-ivan", []);
  node("i8015");
  node("i8037", { apps: [training("2390712")] });

  return { dir, bb, harness, cli, board, telegram, sent, collect, node, training, failNextSends: (count: number) => (failSends = count) };
}

describe("node board", () => {
  it("builds the board from a poll; status keeps its shape", async () => {
    const t = setup();
    await plugin(t.bb);
    const refreshed = await t.cli(["refresh"]);
    expect(refreshed.exitCode).toBe(0);
    // squeue runs with TZ=UTC: its zoneless times are stored and printed as UTC.
    expect(refreshed.stdout).toContain("job 2390711 a7r101 RUNNING on 1 node(s) i8015; ends 2026-11-18 09:23 UTC");
    expect(refreshed.stdout).toContain("alpha-ivan [cluster] up");
    // The board costs no extra connection: one per login alias, one per node.
    expect(readFileSync(join(t.dir, "calls.log"), "utf8").trim().split("\n").sort()).toEqual(["alpha-egor", "alpha-ivan", "i8015", "i8037"]);

    const nodes = await t.board();
    expect(nodes.map((entry) => [entry.node, entry.alias, entry.health, entry.busy, entry.free])).toEqual([
      ["i8015", "alpha-egor", "ok", "idle", true],
      ["i8037", "alpha-egor", "ok", "ours", false],
    ]);
    expect(nodes[1]).toMatchObject({
      cluster: "alpha",
      gpusSeen: 8,
      gpusExpected: 8,
      gpuModel: "A100-SXM4-40GB",
      holder: { jobId: "2390712", name: "a7r102" },
      occupant: "alpha-egor: python train.py --config dflash.yaml",
      processes: [{ pid: 4242, user: "alpha-egor", mine: true, gpuMiB: 30000 }],
    });

    const text = (await t.cli(["nodes"])).stdout;
    expect(text).toContain("2 node(s), 1 free.");
    expect(text).toContain("i8015  alpha  8/8 A100-SXM4-40GB  ok  FREE");
    expect((await t.cli(["nodes", "--free"])).stdout).not.toContain("i8037");
    expect((await t.cli(["nodes", "--kind", "h100"])).stdout).toContain("No node of kind h100.");
    expect((await t.cli(["nodes", "--bogus"])).exitCode).toBe(1);

    const snapshot = JSON.parse((await t.cli(["status", "--json"])).stdout) as Snapshot;
    expect(await t.harness.behavior.callRpc("snapshot", null)).toMatchObject({ hosts: [{ alias: "alpha-egor" }, { alias: "alpha-ivan" }] });
    const egor = snapshot.hosts.find((host) => host.alias === "alpha-egor")!;
    expect(egor.jobs[0]!.gpus).toHaveLength(8);
    expect([egor.jobs[0]!.start, egor.jobs[0]!.end]).toEqual(["2026-11-11T09:23:25Z", "2026-11-18T09:23:25Z"]);
    expect(egor.nodeReads.map((read) => [read.node, read.error, read.gpuError, read.gpuApps?.length])).toEqual([
      ["i8015", null, null, 0],
      ["i8037", null, null, 1],
    ]);
  });

  // The node command needs a Linux node: /proc and coreutils `timeout`.
  it.skipIf(process.platform !== "linux")("reads a node with the real node command: nvidia-smi section, mounts and procs.py", async () => {
    const t = setup();
    // i8015 runs the command the plugin sends, against a fake nvidia-smi:
    // 7 of 8 GPUs answer, one compute process (this test process) and PID 1.
    const bin = join(t.dir, "exec-i8015");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "nvidia-smi"),
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *query-compute-apps*) echo "${process.pid}, 30000"; echo "1, 512" ;;`,
        "  *query-gpu*)",
        '    echo "Unable to determine the device handle for GPU0000:41:00.0: Unknown Error" >&2',
        '    for i in 0 1 2 3 4 5 6; do echo "$i, NVIDIA A100-SXM4-40GB, 97, 30000, 40960"; done ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "nvidia-smi"), 0o755);
    await plugin(t.bb);
    await t.cli(["refresh"]);
    const node = (await t.board())[0]!;
    expect(node).toMatchObject({
      node: "i8015",
      gpusSeen: 7,
      gpusExpected: 8,
      health: "degraded",
      healthReason: "7 of 8 GPUs visible; nvidia-smi: Unable to determine the device handle for GPU0000:41:00.0: Unknown Error",
      busy: "ours",
    });
    expect(node.processes).toHaveLength(2);
    expect(node.processes[0]).toMatchObject({ pid: process.pid, user: userInfo().username, mine: true, gpuMiB: 30000 });
    expect(node.processes[1]).toMatchObject({ pid: 1, mine: userInfo().uid === 0, gpuMiB: 512 });
    const snapshot = JSON.parse((await t.cli(["status", "--json"])).stdout) as Snapshot;
    const egor = snapshot.hosts.find((host) => host.alias === "alpha-egor")!;
    // The mount check of the same command still parses (not mounted on this machine).
    expect(egor.mounts.find((entry) => entry.node === "i8015")!.mounts.map((mount) => mount.state)).toEqual(["absent", "absent", "absent"]);
    expect(egor.jobs[0]!.error).toBeNull();
  });

  it("reports a login node without a writable temp dir as not checked, not as a broken workspace", async () => {
    const t = setup();
    const file = join(t.dir, "alpha-ivan.collect");
    writeFileSync(
      file,
      readFileSync(file, "utf8") +
        ["MNT\tlogin2\t/data/horse\tlustre\tunchecked\t4\t\t/data/horse", "MNT\tlogin2\t/data/quokka\t-\tabsent\t2\t\t/data/quokka", ""].join("\n"),
    );
    await plugin(t.bb);
    const text = (await t.cli(["refresh"])).stdout;
    expect(text).toContain("workspaces: not checked on login2 (no writable /dev/shm or /tmp there)");
    expect(text).not.toContain("MISSING");
    const snapshot = JSON.parse((await t.cli(["status", "--json"])).stdout) as Snapshot;
    const ivan = snapshot.hosts.find((host) => host.alias === "alpha-ivan")!;
    expect(ivan.mounts[0]!.mounts.map((mount) => mount.state)).toEqual(["unchecked", "absent"]);
  });

  it("loads a snapshot saved by the version before the node board", async () => {
    const t = setup();
    // As stored on the live server: a paused account, a holder whose node was not read.
    await t.bb.storage.kv.set("snapshot", {
      order: ["alpha-egor"],
      lastRefreshAt: "2026-11-16T09:05:38.733Z",
      statuses: [
        {
          alias: "alpha-egor",
          kind: "cluster",
          reachable: true,
          error: 'Authenticated to login2.alpha.hpc.tu-dresden.de ([172.24.68.47]:22) using "publickey". — next attempt after 10:05',
          checkedAt: "2026-11-13T05:52:02.423Z",
          durationMs: 3100,
          jobs: [
            {
              id: "2390712",
              state: "RUNNING",
              name: "a7r102",
              partition: "alpha",
              nodeCount: 1,
              nodeList: "i8037",
              elapsed: "6:50:35",
              timeLimit: "7-00:00:00",
              timeLeft: "6-17:09:25",
              start: "2026-11-13T00:01:24",
              end: "2026-11-20T00:01:24",
              reason: "None",
              gres: "gres/gpu:8",
              script: "/home/egsh587h/hold.sh",
              workDir: "/home/egsh587h",
              gpus: [],
              processes: [],
              error: "i8037: connection closed at step: mux_client_request_session: master session id: 2",
            },
          ],
          gpus: [],
          mounts: [],
          stale: true,
          retryAt: "2026-11-16T09:05:38.733Z",
        },
      ],
    });
    await plugin(t.bb);
    const snapshot = (await t.harness.behavior.callRpc("snapshot", null)) as Snapshot;
    expect(snapshot.hosts[0]).toMatchObject({ alias: "alpha-egor", stale: true, nodeReads: [] });
    const view = (await t.harness.behavior.callRpc("board", null)) as BoardView;
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({
      node: "i8037",
      alias: "alpha-egor",
      holder: { jobId: "2390712", name: "a7r102" },
      // checkedAt + time left; Slurm's own end is 2026-11-20T00:01:24 in the cluster's zone (CET).
      holderEndsAt: "2026-11-19T23:01:27.423Z",
      gpusExpected: 8,
      gpusSeen: 0,
      health: "unknown",
      busy: "unknown",
      stale: true,
      free: false,
    });
    const text = (await t.cli(["nodes"])).stdout;
    expect(text).toContain("i8037  alpha  0/8 GPU  UNKNOWN (not read yet)");
    expect(text).toContain("All of this is stale");
    expect((await t.cli(["status"])).stdout).toContain("alpha-egor [cluster] PAUSED");
  });

  it("confirms an idle node with a second poll before it is free", async () => {
    const t = setup({ idleConfirmMinutes: 4 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
    await plugin(t.bb);
    await t.cli(["refresh"]);
    expect((await t.board())[0]).toMatchObject({ node: "i8015", busy: "idle", free: false });
    expect((await t.cli(["nodes"])).stdout).toContain("idle 0m, not confirmed by a second poll yet");
    vi.setSystemTime(new Date("2026-11-17T12:05:00Z"));
    await t.cli(["refresh"]);
    expect((await t.board())[0]).toMatchObject({ node: "i8015", free: true, idleSince: "2026-11-17T12:00:00.000Z" });
  });

  it("serves the board with thread titles to the page", async () => {
    const t = setup();
    await plugin(t.bb);
    await t.cli(["refresh"]);
    await t.cli(["reserve", "i8037", "--note", "dflash"], "thr_a");
    await t.cli(["wait", "--gpus", "8"], "thr_b");
    const view = (await t.harness.behavior.callRpc("board", null)) as BoardView;
    expect(view.nodes.find((entry) => entry.node === "i8037")!.reservation).toMatchObject({ threadId: "thr_a", note: "dflash" });
    expect(view.queue).toHaveLength(1);
    expect(view.threadTitles).toEqual({ thr_a: "Title of thr_a", thr_b: "Title of thr_b" });
  });
});

describe("account problems", () => {
  it("pauses only the account whose key the server refuses; the other account on that server keeps being polled", async () => {
    const t = setup();
    // alpha-egor comes first in the config and shares the server with alpha-ivan.
    writeFileSync(join(t.dir, "alpha-egor.denied"), "");
    await plugin(t.bb);
    await t.cli(["refresh"]);
    let status = (await t.cli(["status"])).stdout;
    expect(status).toMatch(/alpha-egor \[unknown\] PAUSED — login as alpha-egor refused: the server does not accept this account's key/);
    expect(status).toContain("run `bb gpu-monitor resume alpha-egor`");
    expect(status).toMatch(/alpha-ivan \[cluster\] up/);

    // The next refresh leaves the refused account alone and polls the other one.
    await t.cli(["refresh"]);
    const calls = readFileSync(join(t.dir, "calls.log"), "utf8").trim().split("\n");
    expect(calls.filter((call) => call === "alpha-egor")).toHaveLength(1);
    expect(calls.filter((call) => call === "alpha-ivan")).toHaveLength(2);
    expect((await t.cli(["status"])).stdout).toMatch(/alpha-ivan \[cluster\] up/);

    // The key is fixed: resume lifts the pause.
    rmSync(join(t.dir, "alpha-egor.denied"));
    await t.cli(["resume", "alpha-egor"]);
    await t.cli(["refresh"]);
    status = (await t.cli(["status"])).stdout;
    expect(status).toMatch(/alpha-egor \[cluster\] up/);
  });
});

describe("reservations", () => {
  it("reserves for the calling thread and refuses a second thread with holder and start", async () => {
    const t = setup();
    await plugin(t.bb);
    await t.cli(["refresh"]);
    const first = await t.cli(["reserve", "i8015", "--note", "dflash", "--hours", "2"], "thr_a");
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toMatch(/^Reserved i8015 for thr_a until \d{4}-\d\d-\d\d \d\d:\d\d\./);

    const second = await t.cli(["reserve", "i8015"], "thr_b");
    expect(second.exitCode).toBe(1);
    expect(second.stderr).toMatch(/^i8015 is reserved by thread thr_a "Title of thr_a" since \d{4}-\d\d-\d\d \d\d:\d\d, until .*\(dflash\)\. Not reserved for you\./);
    expect((await t.cli(["reserve", "i8015", "--thread", "thr_b"])).exitCode).toBe(1);

    expect((await t.board())[0]).toMatchObject({ node: "i8015", free: false, reservation: { threadId: "thr_a" } });
    expect((await t.cli(["nodes", "--free"])).stdout).toContain("No free node.");
    const listed = await t.cli(["reservations"]);
    expect(listed.stdout).toContain('i8015  thread thr_a "Title of thr_a"  since ');
    expect(JSON.parse((await t.cli(["reservations", "--json"])).stdout).reservations[0]).toMatchObject({
      node: "i8015",
      threadId: "thr_a",
      threadTitle: "Title of thr_a",
      note: "dflash",
    });

    // Same thread again: renewed, not refused.
    expect((await t.cli(["reserve", "i8015"], "thr_a")).stdout).toContain("Renewed: i8015");

    expect((await t.cli(["release", "i8015"], "thr_b")).exitCode).toBe(1);
    expect((await t.cli(["release", "i8015"], "thr_a")).stdout).toBe("Released i8015.");
    expect((await t.cli(["release", "i8015"], "thr_a")).stdout).toBe("i8015 is not reserved.");
    expect((await t.cli(["reservations"])).stdout).toBe("No reservations.");
  });

  it("warns about a node that is degraded or unknown, and validates its arguments", async () => {
    const t = setup();
    t.node("i8015", { gpus: 7 });
    await plugin(t.bb);
    await t.cli(["refresh"]);
    expect((await t.cli(["reserve", "i8015"], "thr_a")).stdout).toContain("Warning: i8015 is DEGRADED (7 of 8 GPUs visible).");
    expect((await t.cli(["reserve", "i9999"], "thr_a")).stdout).toContain("Warning: i9999 is not on the node board");
    const busy = await t.cli(["reserve", "i8037"], "thr_c");
    expect(busy.stdout).toContain("Warning: i8037 already runs GPU processes of the holder account (alpha-egor: python train.py --config dflash.yaml)");
    expect((await t.cli(["reserve", "i8037"], "thr_c")).stdout).not.toContain("Warning");
    await t.cli(["release", "i8037"], "thr_c");
    expect((await t.cli(["reserve"], "thr_a")).exitCode).toBe(1);
    expect((await t.cli(["reserve", "i8037", "--hours", "abc"], "thr_a")).stderr).toContain("--hours must be a number");
    expect((await t.cli(["reserve", "i8037", "--thread", "DFlash thread"])).stderr).toContain("--thread must be a thread id");
    expect((await t.cli(["reserve", "i8037", "--thread", "thr_missing"])).stderr).toBe("Thread thr_missing not found.");
    expect((await t.cli(["reserve", "two words"], "thr_a")).stderr).toContain("is not a node name");
    // Outside a thread: a manual reservation that threads cannot take or release.
    expect((await t.cli(["reserve", "i8037", "--note", "broken fan"])).stdout).toContain("Reserved i8037 for you (no thread)");
    expect((await t.cli(["reserve", "i8037"], "thr_a")).stderr).toContain("reserved by a manual reservation (no thread)");
    expect((await t.cli(["release", "i8037"], "thr_a")).exitCode).toBe(1);
    expect((await t.cli(["release", "i8037"])).exitCode).toBe(0);
  });

  it("drops a reservation that ran out on the next poll, unless its processes still run; survives a reload", async () => {
    const t = setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
    await plugin(t.bb);
    await t.cli(["refresh"]);
    await t.cli(["reserve", "i8015", "--hours", "0.5"], "thr_a");
    await t.cli(["reserve", "i8037", "--hours", "0.5"], "thr_b");

    const reloaded = await t.harness.lifecycle.reload(plugin);
    const cli = (argv: string[]) => reloaded.harness.behavior.runCli(argv, {});
    disposers.push(() => reloaded.harness.lifecycle.dispose());
    expect((await cli(["reservations"])).stdout.split("\n")).toHaveLength(2);

    vi.setSystemTime(new Date("2026-11-17T12:20:00Z"));
    await cli(["refresh"]);
    expect((await cli(["reservations"])).stdout.split("\n")).toHaveLength(2);

    vi.setSystemTime(new Date("2026-11-17T12:40:00Z"));
    await cli(["refresh"]);
    // i8015 is idle: dropped. i8037 still trains: kept.
    const left = await cli(["reservations"]);
    expect(left.stdout).not.toContain("i8015");
    expect(left.stdout).toContain("i8037  thread thr_b");
    expect(left.stdout).toContain("past its time");

    // A poll that cannot read the node says nothing about the training: kept.
    renameSync(join(t.dir, "node-i8037.out"), join(t.dir, "node-i8037.gone"));
    vi.setSystemTime(new Date("2026-11-17T12:50:00Z"));
    await cli(["refresh"]);
    expect((await cli(["nodes"])).stdout).toMatch(/i8037 .* UNKNOWN \(.*Network is unreachable\)/);
    expect((await cli(["reservations"])).stdout).toContain("i8037  thread thr_b");

    // The node answers again and the training has ended: dropped.
    t.node("i8037");
    vi.setSystemTime(new Date("2026-11-17T13:00:00Z"));
    await cli(["refresh"]);
    expect((await cli(["reservations"])).stdout).toBe("No reservations.");
  });

  it("keeps a reservation past its time through a failed poll of its account", async () => {
    const t = setup();
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await t.bb.storage.kv.set("reservations", [
      { node: "i8015", threadId: "thr_a", note: "", since: ago(800), expiresAt: ago(80), source: "cli" },
      { node: "i8037", threadId: "thr_b", note: "", since: ago(800), expiresAt: ago(80), source: "cli" },
    ]);
    await plugin(t.bb);
    await t.cli(["refresh"]);
    // i8015 is idle: dropped. i8037 trains: kept.
    expect((await t.cli(["reservations"])).stdout).toMatch(/^i8037  thread thr_b.*past its time/);

    // The login of the account fails: the poll lists no job at all.
    renameSync(join(t.dir, "alpha-egor.collect"), join(t.dir, "alpha-egor.gone"));
    await t.cli(["refresh"]);
    expect((await t.cli(["nodes"])).stdout).toContain("No nodes on the board");
    expect((await t.cli(["reservations"])).stdout).toContain("i8037  thread thr_b");
    expect((await t.cli(["reserve", "i8037"], "thr_c")).exitCode).toBe(1);

    // It answers again and the training has ended: dropped, and the node can be taken.
    renameSync(join(t.dir, "alpha-egor.gone"), join(t.dir, "alpha-egor.collect"));
    t.node("i8037");
    await t.cli(["resume"]);
    await t.cli(["refresh"]);
    expect((await t.cli(["reservations"])).stdout).toBe("No reservations.");
    expect((await t.cli(["reserve", "i8037"], "thr_c")).exitCode).toBe(0);
  });
});

describe("wait queue", () => {
  it("reserves a node that became free for the first waiting thread and sends it one message", async () => {
    const t = setup();
    t.node("i8015", { apps: [t.training("2390711")] });
    await plugin(t.bb);
    await t.cli(["refresh"]);

    const waiting = await t.cli(["wait", "--gpus", "8", "--kind", "a100", "--min-hours", "24", "--note", "Start the DFlash-Gumbel training."], "thr_w");
    expect(waiting.exitCode).toBe(0);
    expect(waiting.stdout).toContain("Waiting as w1 (position 1 of 1) for 8+ GPUs, a100, holder 24+ h.");
    expect(waiting.stdout).toContain("End your turn now and do not poll.");
    // Asking again does not queue twice.
    expect((await t.cli(["wait", "--gpus", "8", "--kind", "a100", "--min-hours", "24"], "thr_w")).stdout).toContain("Already waiting as w1");
    await t.cli(["wait", "--gpus", "8"], "thr_late");
    expect((await t.cli(["queue"])).stdout.split("\n")).toHaveLength(2);
    expect((await t.cli(["queue"])).stdout).toContain('w1  thread thr_w "Title of thr_w"  8+ GPUs, a100, holder 24+ h  since ');

    await t.cli(["refresh"]);
    expect(t.sent).toEqual([]);

    // The training on i8015 ends.
    t.node("i8015");
    await t.cli(["refresh"]);
    expect(t.sent).toEqual([
      {
        threadId: "thr_w",
        text: "[gpu-monitor] i8015 (8x A100-SXM4-40GB, holder a7r101 #2390711 on alpha-egor, 5d 2h left) is free and reserved for you for 30 min. Start the DFlash-Gumbel training.",
      },
    ]);
    expect(JSON.parse((await t.cli(["queue", "--json"])).stdout).queue.map((entry: { id: string }) => entry.id)).toEqual(["w2"]);
    const reservation = (await t.board())[0]!.reservation!;
    expect(reservation).toMatchObject({ node: "i8015", threadId: "thr_w", source: "queue", note: "Start the DFlash-Gumbel training." });
    expect(Date.parse(reservation.expiresAt) - Date.parse(reservation.since)).toBe(30 * 60_000);

    // Later polls: no second message, and the node is not handed to the next thread.
    await t.cli(["refresh"]);
    expect(t.sent).toHaveLength(1);
    expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
  });

  it("frees the node and tries again minutes later when the thread could not be told; gives up after 3 failures", async () => {
    const t = setup();
    const start = Date.parse("2026-11-17T12:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    const pollAt = async (minutes: number) => {
      vi.setSystemTime(new Date(start + minutes * 60_000));
      await t.cli(["refresh"]);
    };
    const queue = async () => JSON.parse((await t.cli(["queue", "--json"])).stdout).queue as Array<Record<string, unknown>>;
    vi.setSystemTime(new Date(start));
    await plugin(t.bb);
    await t.cli(["refresh"]);
    await t.cli(["wait", "--gpus", "8"], "thr_w");
    t.failNextSends(2);
    await pollAt(1);
    expect(t.sent).toEqual([]);
    expect((await t.cli(["reservations"])).stdout).toBe("No reservations.");
    expect((await queue())[0]).toMatchObject({ id: "w1", failures: 1, offered: null, retryAt: new Date(start + 6 * 60_000).toISOString() });
    // Asking again while the entry waits for its next attempt does not queue twice.
    expect((await t.cli(["wait", "--gpus", "8"], "thr_w")).stdout).toContain("Already waiting as w1");
    // Polls right after a failure do not use up the remaining attempts.
    await pollAt(2);
    await pollAt(3);
    expect((await queue())[0]).toMatchObject({ failures: 1 });
    await pollAt(7);
    expect((await queue())[0]).toMatchObject({ failures: 2 });
    expect(t.sent).toEqual([]);
    await pollAt(13);
    expect(t.sent).toHaveLength(1);
    expect((await t.cli(["queue"])).stdout).toBe("Nobody is waiting.");
    expect((await t.cli(["reservations"])).stdout).toContain("i8015  thread thr_w");

    await t.cli(["release", "i8015"], "thr_w");
    await t.cli(["wait", "--gpus", "8"], "thr_x");
    t.failNextSends(3);
    await pollAt(14);
    await pollAt(20);
    expect(await queue()).toHaveLength(1);
    await pollAt(26);
    expect((await t.cli(["queue"])).stdout).toBe("Nobody is waiting.");
    expect((await t.cli(["reservations"])).stdout).toBe("No reservations.");
    expect(t.sent).toHaveLength(1);
  });

  it("drops an entry whose hand-off was on its way when the plugin stopped, instead of telling the thread twice", async () => {
    const t = setup();
    await t.bb.storage.kv.set("queue", {
      seq: 2,
      entries: [
        { id: "w1", threadId: "thr_w", gpus: 8, kind: null, hosts: null, minHours: null, note: "", createdAt: "2026-11-17T11:00:00.000Z", failures: 0, retryAt: null, offered: "i8015" },
        { id: "w2", threadId: "thr_x", gpus: 64, kind: null, hosts: null, minHours: null, note: "", createdAt: "2026-11-17T11:05:00.000Z", failures: 0, retryAt: null, offered: null },
      ],
    });
    await plugin(t.bb);
    await t.cli(["refresh"]);
    expect(JSON.parse((await t.cli(["queue", "--json"])).stdout).queue.map((entry: { id: string }) => entry.id)).toEqual(["w2"]);
    expect(t.sent).toEqual([]);
    // New entries continue the numbering.
    expect((await t.cli(["wait", "--gpus", "8", "--kind", "h100"], "thr_y")).stdout).toContain("Waiting as w3");
  });

  it("validates wait and unwait", async () => {
    const t = setup();
    await plugin(t.bb);
    await t.cli(["refresh"]);
    expect((await t.cli(["wait"], "thr_w")).stderr).toContain("--gpus is required");
    expect((await t.cli(["wait", "--gpus", "0"], "thr_w")).stderr).toContain("--gpus must be a whole number from 1 to 64");
    expect((await t.cli(["wait", "--gpus", "8"])).stderr).toContain("No thread to message");
    expect((await t.cli(["wait", "--gpus", "8", "--thread", "thr_missing"])).stderr).toBe("Thread thr_missing not found.");
    expect((await t.cli(["wait", "--gpus", "8", "--hosts", "alpha-egor,capella"], "thr_w")).stderr).toContain("unknown: capella");
    expect((await t.cli(["wait", "--gpus", "8", "--hosts", "alpha-ivan"], "thr_w")).exitCode).toBe(0);
    // alpha-ivan holds no node: i8015 is free but does not match.
    await t.cli(["refresh"]);
    expect(t.sent).toEqual([]);
    expect((await t.cli(["unwait", "w9"], "thr_w")).exitCode).toBe(1);
    expect((await t.cli(["unwait", "w1"], "thr_other")).stderr).toContain("belongs to thread thr_w");
    expect((await t.cli(["unwait", "w1"], "thr_w")).stdout).toBe("Removed w1 from the queue.");
    expect((await t.cli(["queue"])).stdout).toBe("Nobody is waiting.");
  });
});

describe("alerts", () => {
  it("sends one Telegram message when a node becomes degraded and tells the thread that reserved it", async () => {
    const t = setup();
    await plugin(t.bb);
    await t.cli(["refresh"]);
    await t.cli(["reserve", "i8037"], "thr_a");
    expect(t.telegram()).toEqual([]);

    t.node("i8037", { gpus: 7, apps: [t.training("2390712")], smiText: "Unable to determine the device handle for GPU0000:41:00.0: Unknown Error" });
    await t.cli(["refresh"]);
    const messages = t.telegram();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("GPU node degraded: i8037");
    expect(messages[0]).toContain("Holder a7r102 (#2390712) on alpha-egor");
    expect(messages[0]).toContain("Seen: 7 of 8 GPUs visible; nvidia-smi: Unable to determine the device handle for GPU0000:41:00.0: Unknown Error");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ threadId: "thr_a" });
    expect(t.sent[0]!.text).toContain("i8037, which this thread reserved, is degraded");
    expect((await t.board())[1]).toMatchObject({ node: "i8037", health: "degraded", free: false });
    // The reservation and the job are untouched.
    expect((await t.cli(["reservations"])).stdout).toContain("i8037  thread thr_a");

    await t.cli(["refresh"]);
    await t.cli(["refresh", "alpha-egor"]);
    expect(t.telegram()).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
  });

  it("sends nothing with alerts turned off", async () => {
    const t = setup({ alerts: false });
    t.node("i8037", { gpus: 7 });
    await plugin(t.bb);
    await t.cli(["refresh"]);
    expect((await t.board())[1]!.health).toBe("degraded");
    expect(t.telegram()).toEqual([]);
  });

  it("warns once when a holder ends soon while it still runs GPU processes", async () => {
    const t = setup();
    t.collect("alpha-egor", [
      { id: "2390711", name: "a7r101", node: "i8015", left: "3:00:00" },
      { id: "2390712", name: "a7r102", node: "i8037", left: "5:30:00" },
    ]);
    await plugin(t.bb);
    await t.cli(["refresh"]);
    await t.cli(["refresh"]);
    const messages = t.telegram();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Holder job ends soon with running processes");
    expect(messages[0]).toMatch(/a7r102 \(#2390712\) on alpha-egor: 5h (29|30)m left/);
    expect(messages[0]).toContain("Still running on i8037: alpha-egor: python train.py --config dflash.yaml");
    expect(messages[0]).not.toContain("a7r101");
    const nodes = await t.board();
    expect(nodes.map((entry) => entry.holderEndsSoon)).toEqual([true, true]);
  });

  it("alerts when a host stays unreachable past downAlertMinutes, between polls, and when it is back", async () => {
    // The plugin's clocks (heartbeat, service loop) run on fake timers here; no background polling.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const t = setup({ backgroundMinutes: 0 });
    await plugin(t.bb);
    await t.cli(["refresh"]);
    expect(t.telegram()).toEqual([]);

    // alpha-ivan stops answering.
    renameSync(join(t.dir, "alpha-ivan.collect"), join(t.dir, "alpha-ivan.collect.gone"));
    const failed = await t.cli(["refresh", "alpha-ivan"]);
    // (A shell that warns about its locale adds a line in front of the ssh error.)
    expect(failed.stdout).toMatch(/alpha-ivan \[cluster\] DOWN — .*ssh: connect to host alpha-ivan port 22: Network is unreachable/);
    expect(t.telegram()).toEqual([]);

    // No poll follows; the 30 s timer of the background service watches the clock.
    const service = t.harness.behavior.runService("background-refresh");
    await vi.advanceTimersByTimeAsync(19 * 60_000 + 30_000);
    expect(t.telegram()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(t.telegram()).toHaveLength(1), { timeout: 10_000 });
    expect(t.telegram()[0]).toMatch(/GPU host unreachable for 20m: alpha-ivan/);
    expect(t.telegram()[0]).toMatch(/Reason \(VPN\/DNS\): .*ssh: connect to host alpha-ivan port 22: Network is unreachable/);
    // Later ticks do not repeat it.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.telegram()).toHaveLength(1);
    service.controller.abort();
    await service.done;
    vi.useRealTimers();

    // The host answers again.
    renameSync(join(t.dir, "alpha-ivan.collect.gone"), join(t.dir, "alpha-ivan.collect"));
    await t.cli(["resume"]);
    await t.cli(["refresh", "alpha-ivan"]);
    const messages = t.telegram();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("GPU host reachable again: alpha-ivan");
  });
});
