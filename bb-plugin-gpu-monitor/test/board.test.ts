import { describe, expect, it } from "vitest";
import {
  expandNodeList,
  formatBoard,
  gpusPerNode,
  idleStreaks,
  jobSecondsLeft,
  kindMatches,
  nodeKey,
  parseSlurmDuration,
} from "../src/board";
import type { Reservation } from "../src/reservations";
import { A100, H100, NOW, app, boardOf, clusterHost, gpus, minutesAgo, nodeOf } from "./fixtures";

describe("Slurm field parsers", () => {
  it("reads durations", () => {
    expect(parseSlurmDuration("5-02:31:26")).toBe(5 * 86400 + 2 * 3600 + 31 * 60 + 26);
    expect(parseSlurmDuration("6:50:35")).toBe(6 * 3600 + 50 * 60 + 35);
    expect(parseSlurmDuration("13:48")).toBe(13 * 60 + 48);
    expect(parseSlurmDuration("0:00")).toBe(0);
    expect(parseSlurmDuration("2-12")).toBe(2 * 86400 + 12 * 3600);
    expect(parseSlurmDuration("UNLIMITED")).toBeNull();
    expect(parseSlurmDuration("")).toBeNull();
  });

  it("falls back to limit minus elapsed when squeue gave no time left (sacct)", () => {
    expect(jobSecondsLeft({ timeLeft: "", timeLimit: "7-00:00:00", elapsed: "6-23:00:00" })).toBe(3600);
    expect(jobSecondsLeft({ timeLeft: "", timeLimit: "UNLIMITED", elapsed: "1:00:00" })).toBeNull();
  });

  it("reads the GPU count per node from gres", () => {
    expect(gpusPerNode("gres/gpu:8")).toBe(8);
    expect(gpusPerNode("gres/gpu:a100:8")).toBe(8);
    expect(gpusPerNode("gpu:4")).toBe(4);
    expect(gpusPerNode("gres/gpu")).toBe(1);
    expect(gpusPerNode("N/A")).toBeNull();
    expect(gpusPerNode("gres/gpumem:10")).toBeNull();
  });

  it("expands node lists", () => {
    expect(expandNodeList("i8015")).toEqual(["i8015"]);
    expect(expandNodeList("i80[15,22-24],c7")).toEqual(["i8015", "i8022", "i8023", "i8024", "c7"]);
    expect(expandNodeList("c[08-10]")).toEqual(["c08", "c09", "c10"]);
    expect(expandNodeList("")).toEqual([]);
  });
});

describe("node health", () => {
  it("is ok when every allocated GPU is visible and nvidia-smi is clean", () => {
    expect(nodeOf({ node: "i8015" })).toMatchObject({ health: "ok", healthReason: null, gpusSeen: 8, gpusExpected: 8 });
  });

  it("is degraded when fewer GPUs are visible than the job allocated", () => {
    const node = nodeOf({ node: "i8022", gpus: gpus("i8022", 7) });
    expect(node).toMatchObject({ health: "degraded", healthReason: "7 of 8 GPUs visible", gpusSeen: 7, gpusExpected: 8 });
  });

  it("is degraded on nvidia-smi error text, also with every GPU listed", () => {
    const node = nodeOf({ node: "i8022", gpuError: "Unable to determine the device handle for GPU0000:41:00.0: Unknown Error" });
    expect(node.health).toBe("degraded");
    expect(node.healthReason).toContain("nvidia-smi: Unable to determine the device handle");
  });

  it("is degraded when nvidia-smi ran and listed no GPU", () => {
    const node = nodeOf({ node: "i8022", gpus: [], gpuError: "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver" });
    expect(node).toMatchObject({ health: "degraded", gpusSeen: 0, busy: "unknown" });
    expect(node.healthReason).toContain("0 of 8 GPUs visible");
  });

  it("is unknown when the node could not be read", () => {
    const node = nodeOf({ node: "i8037", gpus: [], apps: null, readError: "connection timed out" });
    expect(node).toMatchObject({ health: "unknown", healthReason: "connection timed out", busy: "unknown", free: false });
  });

  it("is unknown for a snapshot saved before node reads existed, with nodes from the node list", () => {
    const host = clusterHost("dresden-alpha-egor", [{ node: "i8037" }, { node: "i8015" }], { nodeReads: [] });
    expect(boardOf([host]).map((node) => [node.node, node.health, node.busy])).toEqual([
      ["i8015", "unknown", "unknown"],
      ["i8037", "unknown", "unknown"],
    ]);
  });

  it("does not compare GPU counts when two jobs of the account share the node", () => {
    const host = clusterHost("dresden-capella", [
      { node: "c12", expected: 2, gpus: gpus("c12", 2, 0, 4, H100), partition: "capella" },
      { node: "c12", expected: 2, gpus: [], partition: "capella" },
    ]);
    host.nodeReads = [{ node: "c12", jobIds: host.jobs.map((job) => job.id), error: null, gpuError: null, gpuApps: [], gpuAppsError: null }];
    const board = boardOf([host]);
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({ gpusExpected: null, gpusSeen: 2, health: "ok" });
  });
});

describe("node occupancy", () => {
  it("is idle with every GPU under 5% and no compute process", () => {
    expect(nodeOf({ node: "i8015", gpus: gpus("i8015", 8, 4) })).toMatchObject({ busy: "idle", occupant: null });
  });

  it("is ours with a process of the monitored account, even at 0% utilization", () => {
    const node = nodeOf({ node: "i8015", apps: [app({ gpuMiB: 100 }), app({ pid: 4243, gpuMiB: 30000, command: "python eval.py" })] });
    expect(node.busy).toBe("ours");
    expect(node.occupant).toBe("egsh587h: python eval.py (+1 more)");
    expect(node.processes.map((process) => process.pid)).toEqual([4243, 4242]);
  });

  it("is foreign with only other users' processes", () => {
    const node = nodeOf({ node: "i8015", apps: [app({ user: "?", mine: false, command: "" })] });
    expect(node).toMatchObject({ busy: "foreign", occupant: "?: pid 4242" });
  });

  it("is ours when both the account and another user run there", () => {
    const node = nodeOf({ node: "i8015", apps: [app(), app({ pid: 7, user: "root", mine: false, gpuMiB: 10, command: "nvidia-cuda-mps-server" })] });
    expect(node.busy).toBe("ours");
    expect(node.occupant).toContain("root: nvidia-cuda-mps-server");
  });

  it("is foreign when a GPU works or holds memory without a visible process", () => {
    expect(nodeOf({ node: "i8015", gpus: gpus("i8015", 8, 5) })).toMatchObject({
      busy: "foreign",
      occupant: "GPU utilization 5% without a visible process",
    });
    expect(nodeOf({ node: "i8015", gpus: gpus("i8015", 8, 0, 30000) }).occupant).toBe(
      "29.3 GiB of GPU memory in use without a visible process",
    );
  });

  it("is unknown, never idle, when the process list was not read", () => {
    expect(nodeOf({ node: "i8015", apps: null })).toMatchObject({
      busy: "unknown",
      occupant: "GPU process list not read (nvidia-smi exit code 9)",
      free: false,
    });
    expect(nodeOf({ node: "i8015", gpus: gpus("i8015", 8, null) }).busy).toBe("unknown");
  });
});

describe("holder end", () => {
  it("counts the time left from the moment the job was read", () => {
    const node = nodeOf({ node: "i8015", timeLeft: "10:00:00" }, {}, { checkedAt: minutesAgo(10) });
    expect(node.holderEndsAt).toBe(new Date(NOW + 9 * 3600_000 + 50 * 60_000).toISOString());
    expect(node.holder).toEqual({ jobId: "2390711", name: "a7r101", timeLeft: "9h 50m" });
    expect(node.holderEndsSoon).toBe(false);
  });

  it("flags a holder that ends within holderWarnHours", () => {
    expect(nodeOf({ node: "i8015", timeLeft: "5:59:00" }).holderEndsSoon).toBe(true);
    expect(nodeOf({ node: "i8015", timeLeft: "5:59:00" }, { holderWarnHours: 2 }).holderEndsSoon).toBe(false);
  });

  it("does not flag a job whose whole time limit fits in holderWarnHours", () => {
    const host = clusterHost("dresden-alpha", [{ node: "i8038", timeLeft: "5:54:00" }]);
    host.jobs[0]!.timeLimit = "6:00:00";
    expect(boardOf([host])[0]).toMatchObject({ holderEndsSoon: false, holder: { timeLeft: "5h 53m" } });
    host.jobs[0]!.timeLimit = "6:30:00";
    expect(boardOf([host])[0]!.holderEndsSoon).toBe(true);
  });

  it("has no end when the job reports no usable limit", () => {
    const host = clusterHost("dresden-alpha", [{ node: "i8015", timeLeft: "UNLIMITED" }]);
    host.jobs[0]!.timeLimit = "UNLIMITED";
    expect(boardOf([host])[0]).toMatchObject({ holderEndsAt: null, holderEndsSoon: false });
  });
});

describe("free nodes", () => {
  it("needs two idle polls idleConfirm apart", () => {
    const first = nodeOf({ node: "i8015" }, { idleConfirmMs: 4 * 60_000 });
    expect(first).toMatchObject({ busy: "idle", free: false, idleSince: minutesAgo(1) });
    const streaks = idleStreaks([first]);
    expect(streaks).toEqual({ [nodeKey("dresden-alpha-egor", "i8015")]: minutesAgo(1) });
    // The same single reading, looked at later, is still one sample.
    expect(nodeOf({ node: "i8015" }, { idleConfirmMs: 4 * 60_000, idleSince: streaks, now: NOW + 10 * 60_000 }).free).toBe(false);
    // A second idle reading 2 min later is too close; 5 min later confirms.
    const later = (minutes: number) =>
      nodeOf({ node: "i8015" }, { idleConfirmMs: 4 * 60_000, idleSince: streaks, now: NOW + minutes * 60_000 }, { checkedAt: minutesAgo(1 - minutes) });
    expect(later(2).free).toBe(false);
    expect(later(5)).toMatchObject({ free: true, idleSince: minutesAgo(1) });
  });

  it("starts the idle streak again after the node was busy", () => {
    const busy = nodeOf({ node: "i8015", apps: [app()] }, { idleSince: { [nodeKey("dresden-alpha-egor", "i8015")]: minutesAgo(60) } });
    expect(busy.idleSince).toBeNull();
    expect(idleStreaks([busy])).toEqual({});
  });

  it("is never a stale, degraded, busy or reserved node", () => {
    expect(nodeOf({ node: "i8015" }).free).toBe(true);
    expect(nodeOf({ node: "i8015" }, {}, { checkedAt: minutesAgo(30) })).toMatchObject({ stale: true, free: false, idleSince: null });
    expect(nodeOf({ node: "i8015" }, {}, { stale: true, retryAt: minutesAgo(-5) }).free).toBe(false);
    expect(nodeOf({ node: "i8015" }, {}, { reachable: false }).free).toBe(false);
    expect(nodeOf({ node: "i8015", gpus: gpus("i8015", 7) }).free).toBe(false);
    expect(nodeOf({ node: "i8015", apps: [app()] }).free).toBe(false);
    const reservation: Reservation = { node: "i8015", threadId: "thr_a", note: "", since: minutesAgo(5), expiresAt: minutesAgo(-60), source: "cli" };
    expect(nodeOf({ node: "i8015" }, { reservations: [reservation] })).toMatchObject({ free: false, reservation });
  });

  describe("work without the GPUs", () => {
    const proc = (step: string, depth: number, command: string, ageSeconds = 600) => ({
      node: "i8010",
      step,
      depth,
      count: 1,
      pid: 1000 + depth,
      ageSeconds,
      gpuMiB: 0,
      descendants: 0,
      cwd: "",
      command,
    });
    const holder = [
      proc("batch", 0, "bash /var/spool/slurmd/job2397901/slurm_script"),
      proc("batch", 1, "sleep 3600"),
    ];
    const nodeWith = (processes: ReturnType<typeof proc>[], options = {}) => {
      const host = clusterHost("dresden-alpha-ivan", [{ node: "i8010", jobId: "2397901", jobName: "ldlm-holder-7d30" }]);
      host.jobs[0]!.processes = processes;
      return boardOf([host], options)[0]!;
    };

    it("keeps a node with a dispatcher of the holder account from being free", () => {
      // 2026-11-24 22:42: i8010 was handed to a waiting thread while the
      // colleague's dispatcher already ran there and started a training 10 min later.
      const node = nodeWith([
        ...holder,
        proc("extern", 0, "bash /data/horse/ws/ivkl506h-ldlm/pool-20261124/source-6ca506f33cd7/.run/pool_20261124.sh dispatch 6ca506f 2397901"),
        proc("extern", 1, "sleep 60", 30),
      ]);
      expect(node).toMatchObject({
        busy: "ours",
        occupant: "no GPU use yet: bash pool_20261124.sh dispatch 6ca506f 2397901",
        free: false,
        idleSince: null,
      });
    });

    it("counts a CPU stage of a batch job and a waiting pipeline script", () => {
      expect(nodeWith([...holder.slice(0, 1), proc("batch", 1, "python prepare_data.py --shards 64")]).free).toBe(false);
      expect(nodeWith([...holder, proc("extern", 0, "bash /data/horse/ws/x/after_lin.sh"), proc("extern", 1, "sleep 300")]).occupant).toBe(
        "no GPU use yet: bash after_lin.sh",
      );
    });

    it("leaves a node free with only the holder script, waits, shells, multiplexers and exited processes", () => {
      const node = nodeWith([
        ...holder,
        proc("extern", 0, "tmux: server"),
        proc("extern", 1, "-bash"),
        proc("extern", 1, "/bin/bash -l"),
        proc("extern", 0, "tail -f /data/horse/ws/x/logs/train.log"),
        proc("extern", 0, "nvidia-smi -l 5"),
        proc("0", 0, "sleep infinity"),
        proc("extern", 0, "[python3]"),
      ]);
      expect(node).toMatchObject({ busy: "idle", occupant: null, free: true });
    });

    it("leaves GPU occupancy as it is when the GPUs are in use", () => {
      const host = clusterHost("dresden-alpha-ivan", [{ node: "i8010", apps: [app({ user: "ivkl506h" })] }]);
      host.jobs[0]!.processes = [proc("extern", 0, "bash pool.sh dispatch")];
      expect(boardOf([host])[0]).toMatchObject({ busy: "ours", occupant: "ivkl506h: python train.py --config dflash.yaml" });
    });
  });

  it("shows a reservation past its time only while the account's processes run", () => {
    const expired: Reservation = { node: "i8015", threadId: "thr_a", note: "", since: minutesAgo(900), expiresAt: minutesAgo(5), source: "cli" };
    expect(nodeOf({ node: "i8015" }, { reservations: [expired] })).toMatchObject({ reservation: null, free: true });
    expect(nodeOf({ node: "i8015", apps: [app()] }, { reservations: [expired] }).reservation).toEqual(expired);
  });
});

describe("the board", () => {
  const capella = clusterHost("dresden-capella-ivan", [
    { node: "c12", jobName: "dima-holder-c1", partition: "capella", expected: 4, gpus: gpus("c12", 4, 0, 4, H100) },
  ]);
  const alpha = clusterHost("dresden-alpha-egor", [{ node: "i8037", apps: [app()] }, { node: "i8015" }]);

  it("lists nodes of every account, sorted by cluster and node; pending jobs hold none", () => {
    alpha.jobs.push({ ...alpha.jobs[0]!, id: "2393154", state: "PENDING", nodeList: "", gpus: [] });
    const board = boardOf([alpha, capella]);
    expect(board.map((node) => `${node.cluster}/${node.node}@${node.alias}`)).toEqual([
      "alpha/i8015@dresden-alpha-egor",
      "alpha/i8037@dresden-alpha-egor",
      "capella/c12@dresden-capella-ivan",
    ]);
    expect(board[2]).toMatchObject({ gpuModel: "H100", gpusExpected: 4, holder: { name: "dima-holder-c1" } });
  });

  it("lists a plain machine without a holder; its occupancy is not read", () => {
    const machine = clusterHost("my-gpu-box", [], { kind: "machine", gpus: gpus("box", 2, 0, 4, "NVIDIA RTX 4090") });
    expect(boardOf([machine])[0]).toMatchObject({
      node: "box",
      cluster: "my-gpu-box",
      holder: null,
      health: "ok",
      busy: "unknown",
      free: false,
    });
  });

  it("matches --kind against the GPU model", () => {
    const [i8015, , c12] = boardOf([alpha, capella]);
    expect(kindMatches(i8015!, "a100")).toBe(true);
    expect(kindMatches(i8015!, "H100")).toBe(false);
    expect(kindMatches(c12!, "h100")).toBe(true);
    expect(kindMatches(c12!, null)).toBe(true);
    expect(A100).toContain("A100");
  });

  it("prints one line per node", () => {
    const reservation: Reservation = { node: "i8037", threadId: "thr_a", note: "dflash", since: minutesAgo(5), expiresAt: minutesAgo(-90), source: "cli" };
    const degraded = clusterHost("dresden-alpha", [{ node: "i8022", jobName: "hold22", jobId: "77", gpus: gpus("i8022", 7), timeLeft: "3:00:00" }]);
    const text = formatBoard(boardOf([alpha, degraded], { reservations: [reservation] }), { thr_a: "DFlash Gumbel" }, NOW);
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "i8015  alpha  8/8 A100-SXM4-40GB  ok  FREE (idle 0m)  holder a7r102 #2390712 on dresden-alpha-egor, 5d 2h left  read 1m ago",
    );
    expect(lines[1]).toContain("i8022  alpha  7/8 A100-SXM4-40GB  DEGRADED (7 of 8 GPUs visible)  idle  holder hold22 #77 on dresden-alpha, 2h 59m left (ENDS SOON)");
    expect(lines[2]).toContain("ours: egsh587h: python train.py --config dflash.yaml");
    expect(lines[2]).toContain('reserved by thread thr_a "DFlash Gumbel" for 1h 30m more: dflash');
  });
});
