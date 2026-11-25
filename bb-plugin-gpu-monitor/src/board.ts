// The node board: one list of GPU nodes across every monitored host and
// account, with health, occupancy and the end of the holder job. Pure
// functions over the last snapshot; server.ts stores and serves the result.
import { z } from "zod";
import type { Gpu, GpuApp, HostStatus, Job, NodeRead } from "../server";
import { isLive, reservationSchema, type NodeState, type Reservation } from "./reservations";

/** A node is idle only when every GPU is below this utilization (percent). */
export const IDLE_MAX_UTILIZATION = 5;
/** GPU memory above this with no visible process means somebody uses the GPU. */
export const IDLE_MAX_MEMORY_MIB = 2500;

export const boardNodeSchema = z.object({
  node: z.string(),
  /** SSH alias of the account whose job holds the node. */
  alias: z.string(),
  /** Slurm partition (alpha, capella); the alias for a plain machine. */
  cluster: z.string(),
  /** The account's job on the node that ends first; null on a plain machine. */
  holder: z.object({ jobId: z.string(), name: z.string(), timeLeft: z.string() }).nullable(),
  /** ISO time; null when the job reports no usable time limit. */
  holderEndsAt: z.string().nullable(),
  /** The holder ends within `holderWarnHours`; never for a job whose whole time limit is that short. */
  holderEndsSoon: z.boolean(),
  gpuModel: z.string().nullable(),
  /** GPUs the job allocated on this node; null when unknown. */
  gpusExpected: z.number().nullable(),
  gpusSeen: z.number(),
  gpus: z.array(
    z.object({
      index: z.number(),
      utilization: z.number().nullable(),
      memoryUsedMiB: z.number().nullable(),
      memoryTotalMiB: z.number().nullable(),
    }),
  ),
  /** GPU compute processes of every user, largest first. */
  processes: z.array(
    z.object({
      pid: z.number(),
      /** Login name of the owner; "?" when the node hides it. */
      user: z.string(),
      /** Owned by the account that the alias logs in as. */
      mine: z.boolean(),
      gpuMiB: z.number(),
      command: z.string(),
    }),
  ),
  health: z.enum(["ok", "degraded", "unknown"]),
  healthReason: z.string().nullable(),
  busy: z.enum(["idle", "ours", "foreign", "unknown"]),
  /** Who uses the GPUs, or why occupancy is unknown; null when idle. */
  occupant: z.string().nullable(),
  /** First poll of the current unbroken idle streak. */
  idleSince: z.string().nullable(),
  checkedAt: z.string().nullable(),
  /** The host is down or paused, or the data is too old to act on. */
  stale: z.boolean(),
  reservation: reservationSchema.nullable(),
  /** Fresh, healthy, idle in two polls `idleConfirmMinutes` apart, unreserved. */
  free: z.boolean(),
});
export type BoardNode = z.infer<typeof boardNodeSchema>;

export type BoardOptions = {
  now: number;
  holderWarnHours: number;
  /** Data older than this is stale. */
  staleMs: number;
  /** A node is free only after two idle polls at least this far apart. */
  idleConfirmMs: number;
  /** Start of each node's idle streak from the previous poll, by `nodeKey`. */
  idleSince: Record<string, string>;
  reservations: Reservation[];
};

export const nodeKey = (alias: string, node: string) => `${alias}/${node}`;

/** Seconds in a Slurm time (`1-21:28:34`, `6:50:35`, `13:48`, `30`); null for UNLIMITED and the like. */
export function parseSlurmDuration(value: string): number | null {
  const match = /^(?:(\d+)-)?(\d+)(?::(\d+))?(?::(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const days = match[1] === undefined ? null : Number(match[1]);
  const parts = [match[2], match[3], match[4]].filter((part) => part !== undefined).map(Number);
  let seconds: number;
  if (days !== null) {
    // days-hours[:minutes[:seconds]]
    seconds = (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  } else if (parts.length === 3) {
    seconds = parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  } else if (parts.length === 2) {
    seconds = parts[0]! * 60 + parts[1]!;
  } else {
    seconds = parts[0]! * 60;
  }
  return (days ?? 0) * 86400 + seconds;
}

/** Time the job had left when it was read; from the limit and elapsed time when squeue gave none (sacct). */
export function jobSecondsLeft(job: Pick<Job, "timeLeft" | "timeLimit" | "elapsed">): number | null {
  const left = parseSlurmDuration(job.timeLeft);
  if (left !== null) return left;
  const limit = parseSlurmDuration(job.timeLimit);
  const elapsed = parseSlurmDuration(job.elapsed);
  return limit === null || elapsed === null ? null : Math.max(0, limit - elapsed);
}

/** GPUs per node from `squeue %b` (`gres/gpu:8`, `gres/gpu:a100:8`, `gpu:4`); null when it names none. */
export function gpusPerNode(gres: string): number | null {
  const match = /(?:^|[/,:])gpu(?::[A-Za-z][\w.-]*)?(?::(\d+))?(?=$|[,(])/.exec(gres);
  if (!match) return null;
  return match[1] === undefined ? 1 : Number(match[1]);
}

/** Expand a Slurm node list: `i80[15,22-24],c7` -> i8015 i8022 i8023 i8024 c7. */
export function expandNodeList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of list.trim()) {
    if (char === "[") depth += 1;
    if (char === "]") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  const expand = (part: string): string[] => {
    const match = /^([^[]*)\[([^\]]*)\](.*)$/.exec(part);
    if (!match) return part === "" ? [] : [part];
    const tails = match[3] === "" ? [""] : expand(match[3]!);
    const names: string[] = [];
    for (const range of match[2]!.split(",")) {
      const [from, to = from] = range.split("-");
      if (from === undefined || !/^\d+$/.test(from) || !/^\d+$/.test(to)) continue;
      for (let value = Number(from); value <= Number(to) && names.length < 1024; value += 1) {
        for (const tail of tails) names.push(`${match[1]}${String(value).padStart(from.length, "0")}${tail}`);
      }
    }
    return names;
  };
  return [...new Set(parts.flatMap(expand))];
}

/** `5d 2h`, `5h 40m`, `12m`. */
export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const shortCommand = (command: string) => (command.length > 70 ? `${command.slice(0, 69)}…` : command);

/** "user: command (+2 more)" per owner, largest GPU memory first. */
function describeProcesses(apps: GpuApp[]): string {
  const users = [...new Set(apps.map((app) => app.user))];
  return users
    .map((user) => {
      const own = apps.filter((app) => app.user === user);
      const top = own[0]!;
      return `${user}: ${shortCommand(top.command) || `pid ${top.pid}`}${own.length > 1 ? ` (+${own.length - 1} more)` : ""}`;
    })
    .join("; ");
}

function nodeHealth(
  machine: boolean,
  read: NodeRead | null,
  seen: number,
  expected: number | null,
): Pick<BoardNode, "health" | "healthReason"> {
  if (!machine && (read === null || read.error !== null)) {
    return { health: "unknown", healthReason: read?.error ?? "not read yet" };
  }
  const problems: string[] = [];
  if (expected !== null && seen < expected) problems.push(`${seen} of ${expected} GPUs visible`);
  else if (seen === 0) problems.push("no GPUs reported");
  if (read?.gpuError) problems.push(`nvidia-smi: ${read.gpuError}`);
  return problems.length > 0
    ? { health: "degraded", healthReason: problems.join("; ") }
    : { health: "ok", healthReason: null };
}

/**
 * Commands that do no work of their own: waits, shells at a prompt, terminal
 * multiplexers and the tools people watch a node with.
 */
const IDLE_COMMAND =
  /^(?:\S*\/)?(?:sleep|tail|wait|cat|tmux|screen|nvidia-smi|nvtop|watch|top|htop|ps|less|more)(?=[\s:]|$)|^-?(?:\S*\/)?(?:ba|z|da|k|tc|c|fi)?sh(?:\s+-[a-z]+)*$/;
/** The job's own batch script, which a holder job keeps alive with `sleep`. */
const BATCH_SCRIPT = /\/slurm_script(?:\s|$)/;
/** procs.py prints `[comm]` for a process without a command line: one that exited (a zombie). */
const NO_COMMAND = /^\[[^\]]*\]$/;
/** `bash /data/.../.run/pool.sh dispatch` -> `bash pool.sh dispatch`. */
const withoutDirs = (command: string) => command.replace(/(?:\/[^\s/]+)+\/([^\s/]+)/g, "$1");

/**
 * A process of the holder account that works on the node without the GPUs
 * yet: a dispatcher that waits for the GPUs, a pipeline between two stages,
 * a test run before a training. The node is in use then, although its GPUs
 * are idle. Null when the job runs only its batch script, waits and shells.
 */
export function cpuWork(jobs: Job[], node: string): string | null {
  const work = jobs
    .flatMap((job) => job.processes)
    .filter((proc) => {
      const command = proc.command.trim();
      return proc.node === node && !BATCH_SCRIPT.test(command) && !IDLE_COMMAND.test(command) && !NO_COMMAND.test(command);
    })
    .sort((a, b) => a.depth - b.depth || b.ageSeconds - a.ageSeconds);
  if (work.length === 0) return null;
  const count = work.reduce((sum, proc) => sum + proc.count, 0);
  return `${shortCommand(withoutDirs(work[0]!.command))}${count > 1 ? ` (+${count - 1} more)` : ""}`;
}

function nodeOccupancy(machine: boolean, read: NodeRead | null, gpus: Gpu[]): Pick<BoardNode, "busy" | "occupant"> {
  const apps = read?.gpuApps ?? null;
  if (apps !== null && apps.some((app) => app.mine)) return { busy: "ours", occupant: describeProcesses(apps) };
  if (apps !== null && apps.length > 0) return { busy: "foreign", occupant: describeProcesses(apps) };
  if (gpus.length === 0) return { busy: "unknown", occupant: "no GPU data" };
  if (apps === null) {
    return {
      busy: "unknown",
      occupant: machine
        ? "GPU processes are not read on plain machines"
        : `GPU process list not read${read?.gpuAppsError ? ` (${read.gpuAppsError})` : ""}`,
    };
  }
  if (gpus.some((gpu) => gpu.utilization === null)) return { busy: "unknown", occupant: "GPU utilization not reported" };
  const utilization = Math.max(...gpus.map((gpu) => gpu.utilization ?? 0));
  if (utilization >= IDLE_MAX_UTILIZATION) {
    return { busy: "foreign", occupant: `GPU utilization ${utilization}% without a visible process` };
  }
  const memory = Math.max(...gpus.map((gpu) => gpu.memoryUsedMiB ?? 0));
  if (memory > IDLE_MAX_MEMORY_MIB) {
    return { busy: "foreign", occupant: `${(memory / 1024).toFixed(1)} GiB of GPU memory in use without a visible process` };
  }
  return { busy: "idle", occupant: null };
}

function describeNode(
  host: HostStatus,
  node: string,
  jobs: Job[],
  gpus: Gpu[],
  read: NodeRead | null,
  stale: boolean,
  options: BoardOptions,
): BoardNode {
  const machine = host.kind !== "cluster";
  const checked = host.checkedAt === null ? null : Date.parse(host.checkedAt);
  // The job that ends first limits how long the node stays with the account.
  const holder =
    jobs
      .map((job) => ({ job, left: jobSecondsLeft(job) }))
      .sort((a, b) => (a.left ?? Number.MAX_SAFE_INTEGER) - (b.left ?? Number.MAX_SAFE_INTEGER))[0] ?? null;
  const endsAt = holder !== null && holder.left !== null && checked !== null ? checked + holder.left * 1000 : null;
  // With several jobs of one account on a node, the session lands in one of
  // them and sees only that job's GPUs: no count to compare with.
  const expected = jobs.length === 1 ? gpusPerNode(jobs[0]!.gres) : null;
  const sorted = [...gpus].sort((a, b) => a.index - b.index);
  const processes = [...(read?.gpuApps ?? [])].sort((a, b) => b.gpuMiB - a.gpuMiB);
  const sortedRead = read === null ? null : { ...read, gpuApps: read.gpuApps === null ? null : processes };
  const health = nodeHealth(machine, read, sorted.length, expected);
  const gpuOccupancy = nodeOccupancy(machine, sortedRead, sorted);
  // Idle GPUs with a working process of the holder account: in use all the same.
  const work = gpuOccupancy.busy === "idle" ? cpuWork(jobs, node) : null;
  const occupancy: Pick<BoardNode, "busy" | "occupant"> =
    work === null ? gpuOccupancy : { busy: "ours", occupant: `no GPU use yet: ${work}` };
  const idle = !stale && health.health === "ok" && occupancy.busy === "idle";
  // A job whose whole time limit fits in the warning window ends soon from its
  // start on: its end is planned, not news.
  const limit = holder === null ? null : parseSlurmDuration(holder.job.timeLimit);
  const warnMs = options.holderWarnHours * 3600_000;
  const shortJob = limit !== null && limit * 1000 <= warnMs;
  const idleSince = idle ? (options.idleSince[nodeKey(host.alias, node)] ?? host.checkedAt) : null;
  return {
    node,
    alias: host.alias,
    cluster: jobs[0]?.partition || host.alias,
    holder:
      holder === null
        ? null
        : {
            jobId: holder.job.id,
            name: holder.job.name,
            timeLeft: endsAt === null ? "unknown" : formatSpan(endsAt - options.now),
          },
    holderEndsAt: endsAt === null ? null : new Date(endsAt).toISOString(),
    holderEndsSoon: endsAt !== null && !shortJob && endsAt - options.now <= warnMs,
    gpuModel: sorted[0]?.name.replace(/^NVIDIA /, "") || null,
    gpusExpected: expected,
    gpusSeen: sorted.length,
    gpus: sorted.map(({ index, utilization, memoryUsedMiB, memoryTotalMiB }) => ({
      index,
      utilization,
      memoryUsedMiB,
      memoryTotalMiB,
    })),
    processes: processes.map(({ pid, user, mine, gpuMiB, command }) => ({ pid, user, mine, gpuMiB, command })),
    ...health,
    ...occupancy,
    idleSince,
    checkedAt: host.checkedAt,
    stale,
    // Set by buildBoard, which sees the node under every account.
    reservation: null,
    free: false,
  };
}

/**
 * "down": the monitor gets no data from the host (connection failed or
 * paused, or Slurm does not answer). "unknown": never polled, or the poll was
 * interrupted on this computer's side.
 */
export function hostAvailability(host: HostStatus): "up" | "down" | "unknown" {
  if (host.stale) return host.retryAt === null ? "unknown" : "down";
  if (!host.reachable) return host.checkedAt === null && host.error === null ? "unknown" : "down";
  if (host.kind === "cluster" && host.error !== null && /^squeue:/.test(host.error) && !/jobs listed from sacct/.test(host.error)) {
    return "down";
  }
  return "up";
}

/**
 * What reservations need to know about a node name (see `NodeState`), over
 * every account that sees the node. A node that is not on the board is "gone"
 * only when every host answered its last poll, so a failed poll, which lists
 * no jobs, does not look like a holder job that ended.
 */
export function nodeStates(
  hosts: HostStatus[],
  nodes: BoardNode[],
  options: Pick<BoardOptions, "now" | "staleMs">,
): (name: string) => NodeState {
  const complete = hosts.every(
    (host) =>
      hostAvailability(host) === "up" && host.checkedAt !== null && options.now - Date.parse(host.checkedAt) <= options.staleMs,
  );
  return (name) => {
    const rows = nodes.filter((node) => node.node === name);
    if (rows.length === 0) return complete ? "gone" : "unknown";
    // A row with busy "idle", "ours" or "foreign" had its GPU process list read.
    const read = (node: BoardNode) => !node.stale && node.busy !== "unknown";
    if (rows.some((node) => read(node) && node.processes.some((process) => process.mine))) return "running";
    return rows.every(read) ? "quiet" : "unknown";
  };
}

/** Every node of a running job on a cluster, and every plain machine with GPUs. */
export function buildBoard(hosts: HostStatus[], options: BoardOptions): BoardNode[] {
  const nodes: BoardNode[] = [];
  for (const host of hosts) {
    const checked = host.checkedAt === null ? null : Date.parse(host.checkedAt);
    const stale = !host.reachable || host.stale || checked === null || options.now - checked > options.staleMs;
    if (host.kind === "cluster") {
      const jobsByNode = new Map<string, Job[]>();
      for (const job of host.jobs) {
        if (job.state !== "RUNNING") continue;
        const read = host.nodeReads.filter((entry) => entry.jobIds.includes(job.id)).map((entry) => entry.node);
        // Snapshots of older versions have no node reads: use the node list.
        for (const node of read.length > 0 ? read : expandNodeList(job.nodeList)) {
          jobsByNode.set(node, [...(jobsByNode.get(node) ?? []), job]);
        }
      }
      const gpus = host.jobs.flatMap((job) => job.gpus);
      for (const [node, jobs] of jobsByNode) {
        const read = host.nodeReads.find((entry) => entry.node === node) ?? null;
        nodes.push(describeNode(host, node, jobs, gpus.filter((gpu) => gpu.node === node), read, stale, options));
      }
    } else {
      for (const node of new Set(host.gpus.map((gpu) => gpu.node))) {
        nodes.push(describeNode(host, node, [], host.gpus.filter((gpu) => gpu.node === node), null, stale, options));
      }
    }
  }
  // A reservation is by node name: judge it once, over every account's view of the node.
  const stateOf = nodeStates(hosts, nodes, options);
  for (const node of nodes) {
    node.reservation =
      options.reservations.find((entry) => entry.node === node.node && isLive(entry, stateOf(node.node), options.now)) ?? null;
    const confirmed =
      node.idleSince !== null &&
      node.checkedAt !== null &&
      Date.parse(node.checkedAt) - Date.parse(node.idleSince) >= options.idleConfirmMs;
    node.free = confirmed && node.reservation === null;
  }
  return nodes.sort(
    (a, b) =>
      a.cluster.localeCompare(b.cluster) ||
      a.node.localeCompare(b.node, undefined, { numeric: true }) ||
      a.alias.localeCompare(b.alias),
  );
}

/** The idle streaks to keep for the next poll. */
export function idleStreaks(nodes: BoardNode[]): Record<string, string> {
  return Object.fromEntries(
    nodes.flatMap((node) => (node.idleSince === null ? [] : [[nodeKey(node.alias, node.node), node.idleSince]])),
  );
}

/** Case-insensitive match of `--kind a100` against the GPU model name. */
export const kindMatches = (node: BoardNode, kind: string | null) =>
  kind === null || (node.gpuModel ?? "").toLowerCase().includes(kind.toLowerCase());

export const describeGpus = (node: BoardNode) =>
  `${node.gpusSeen}${node.gpusExpected !== null && node.gpusExpected !== node.gpusSeen ? `/${node.gpusExpected}` : ""}x ${
    node.gpuModel ?? "GPU"
  }`;

export const describeHolder = (node: BoardNode) =>
  node.holder === null
    ? `machine ${node.alias}`
    : `holder ${node.holder.name} #${node.holder.jobId} on ${node.alias}, ${node.holder.timeLeft} left`;

/** Who holds a reservation, for people and agents: `thr_x "title"` or `a manual reservation`. */
export function describeHolderThread(reservation: Reservation, titles: Record<string, string>): string {
  if (reservation.threadId === null) return "a manual reservation (no thread)";
  const title = titles[reservation.threadId];
  return `thread ${reservation.threadId}${title ? ` "${title}"` : ""}`;
}

/** The board as compact text for `bb gpu-monitor nodes`. */
export function formatBoard(nodes: BoardNode[], titles: Record<string, string>, now: number): string {
  return nodes
    .map((node) => {
      const state =
        node.health === "ok" ? "ok" : `${node.health.toUpperCase()}${node.healthReason ? ` (${node.healthReason})` : ""}`;
      const idleFor =
        node.idleSince !== null && node.checkedAt !== null
          ? formatSpan(Date.parse(node.checkedAt) - Date.parse(node.idleSince))
          : null;
      const busy = node.free
        ? `FREE (idle ${idleFor})`
        : node.busy !== "idle"
          ? `${node.busy}${node.occupant ? `: ${node.occupant}` : ""}`
          : node.reservation || idleFor === null
            ? "idle"
            : `idle ${idleFor}, not confirmed by a second poll yet`;
      const parts = [
        node.node,
        node.cluster,
        `${node.gpusSeen}/${node.gpusExpected ?? "?"} ${node.gpuModel ?? "GPU"}`,
        state,
        busy,
        `${describeHolder(node)}${node.holderEndsSoon ? " (ENDS SOON)" : ""}`,
      ];
      if (node.reservation) {
        const expires = Date.parse(node.reservation.expiresAt);
        parts.push(
          `reserved by ${describeHolderThread(node.reservation, titles)} ${
            expires > now ? `for ${formatSpan(expires - now)} more` : "(past its time; kept while its processes run or the node cannot be read)"
          }${node.reservation.note ? `: ${node.reservation.note}` : ""}`,
        );
      }
      parts.push(
        node.stale
          ? `STALE (${node.checkedAt ? `read ${formatSpan(now - Date.parse(node.checkedAt))} ago` : "never read"})`
          : `read ${formatSpan(now - Date.parse(node.checkedAt!))} ago`,
      );
      return parts.join("  ");
    })
    .join("\n");
}
