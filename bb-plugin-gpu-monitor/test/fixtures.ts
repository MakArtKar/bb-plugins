// Snapshot fixtures in the shape `bb gpu-monitor status --json` returns:
// Alpha holders (i80xx, 8x A100) and Capella holders (cNN, 4x H100).
import { buildBoard, type BoardNode, type BoardOptions } from "../src/board";
import type { Gpu, GpuApp, HostStatus, Job, NodeRead } from "../server";

export const NOW = Date.parse("2026-11-17T12:00:00.000Z");
export const minutesAgo = (minutes: number, from = NOW) => new Date(from - minutes * 60_000).toISOString();

export const A100 = "NVIDIA A100-SXM4-40GB";
export const H100 = "NVIDIA H100";

export function gpus(node: string, count: number, utilization: number | null = 0, memoryUsedMiB = 4, name = A100): Gpu[] {
  return Array.from({ length: count }, (_, index) => ({
    node,
    index,
    name,
    utilization,
    memoryUsedMiB,
    memoryTotalMiB: 40960,
  }));
}

export function app(overrides: Partial<GpuApp> = {}): GpuApp {
  return { pid: 4242, user: "egsh587h", mine: true, gpuMiB: 30000, jobId: "2390711", command: "python train.py --config dflash.yaml", ...overrides };
}

export type NodeSpec = {
  node: string;
  jobId?: string;
  jobName?: string;
  partition?: string;
  /** GPUs the job allocated on the node (gres). */
  expected?: number;
  gpus?: Gpu[];
  apps?: GpuApp[] | null;
  /** squeue %L when the node was read. */
  timeLeft?: string;
  readError?: string | null;
  gpuError?: string | null;
};

/** One reachable cluster account with one single-node holder job per node. */
export function clusterHost(alias: string, nodes: NodeSpec[], overrides: Partial<HostStatus> = {}): HostStatus {
  const jobs: Job[] = nodes.map((spec, index) => ({
    id: spec.jobId ?? String(2390711 + index),
    state: "RUNNING",
    name: spec.jobName ?? `a7r10${index + 1}`,
    partition: spec.partition ?? "alpha",
    nodeCount: 1,
    nodeList: spec.node,
    elapsed: "1-21:28:34",
    timeLimit: "7-00:00:00",
    timeLeft: spec.timeLeft ?? "5-02:31:26",
    start: "2026-11-11T09:23:25",
    end: "2026-11-18T09:23:25",
    reason: "None",
    gres: `gres/gpu:${spec.expected ?? 8}`,
    script: "/home/egsh587h/hold.sh",
    workDir: "/home/egsh587h",
    gpus: spec.gpus ?? gpus(spec.node, spec.expected ?? 8),
    processes: [],
    error: null,
  }));
  const nodeReads: NodeRead[] = nodes.map((spec, index) => ({
    node: spec.node,
    jobIds: [jobs[index]!.id],
    error: spec.readError ?? null,
    gpuError: spec.gpuError ?? null,
    gpuApps: spec.apps === undefined ? [] : spec.apps,
    gpuAppsError: spec.apps === null && !spec.readError ? "nvidia-smi exit code 9" : null,
  }));
  return {
    alias,
    kind: "cluster",
    reachable: true,
    error: null,
    checkedAt: minutesAgo(1),
    durationMs: 4200,
    jobs,
    gpus: [],
    mounts: [],
    nodeReads,
    stale: false,
    retryAt: null,
    backgroundOff: null,
    ...overrides,
  };
}

export const OPTIONS: BoardOptions = {
  now: NOW,
  holderWarnHours: 6,
  staleMs: 22 * 60_000,
  idleConfirmMs: 0,
  idleSince: {},
  reservations: [],
};

export const boardOf = (hosts: HostStatus[], options: Partial<BoardOptions> = {}): BoardNode[] =>
  buildBoard(hosts, { ...OPTIONS, ...options });

/** The single node of a one-node board. */
export const nodeOf = (spec: NodeSpec, options: Partial<BoardOptions> = {}, host: Partial<HostStatus> = {}): BoardNode =>
  boardOf([clusterHost("dresden-alpha-egor", [spec], host)], options)[0]!;
