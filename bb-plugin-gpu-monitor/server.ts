// bb-plugin-gpu-monitor — polls GPU hosts over SSH and serves snapshots.
//
// Hosts come from ~/.ssh/config: every `Host` block that contains a
// `# gpu-monitor` comment is monitored. collect.sh runs on the remote side
// (`ssh <alias> bash -s`) and prints tab-separated records; this file only
// parses them. No agent is involved, so polling costs no tokens.
//
// There is no background polling: hosts are polled only when the user presses
// Refresh (or runs `bb gpu-monitor refresh`). Unattended polling from a laptop
// that sleeps and wakes kept tripping ZIH sshd PerSourcePenalties.
//
// The node board (src/board.ts) is derived from each snapshot. After every
// poll the plugin drops ended node reservations, gives free nodes to the wait
// queue and raises alerts (src/reservations.ts, src/queue.ts, src/alerts.ts).
import { spawn, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { emptyAlertState, evaluateAlerts, pauseDownClocks, type AlertState } from "./src/alerts";
import {
  boardNodeSchema,
  buildBoard,
  describeHolderThread,
  formatBoard,
  idleStreaks,
  kindMatches,
  nodeStates,
  type BoardNode,
} from "./src/board";
import { numberOption, parseArgs } from "./src/cli";
import { NODE_QUERY, parseGpuApps, parseSmi } from "./src/noderead";
import {
  assignNodes,
  describeWait,
  GRACE_MINUTES,
  handoffMessage,
  MAX_FAILURES,
  RETRY_MINUTES,
  waitEntrySchema,
  type WaitEntry,
} from "./src/queue";
import { prune, release, reserve, type Reservation } from "./src/reservations";

const gpuSchema = z.object({
  node: z.string(),
  index: z.number(),
  name: z.string(),
  utilization: z.number().nullable(),
  memoryUsedMiB: z.number().nullable(),
  memoryTotalMiB: z.number().nullable(),
});
export type Gpu = z.infer<typeof gpuSchema>;

/**
 * One line of a job's process tree on a node: a process, or `count` sibling
 * processes with the same command line. Trees start at each step's root
 * processes (batch script, srun tasks, ssh or tmux sessions in "extern").
 */
const procSchema = z.object({
  node: z.string(),
  step: z.string(),
  depth: z.number(),
  count: z.number(),
  pid: z.number(),
  ageSeconds: z.number(),
  /** GPU memory of these processes and all their descendants. */
  gpuMiB: z.number(),
  descendants: z.number(),
  /** Working directory; empty when equal to the parent line's. */
  cwd: z.string(),
  command: z.string(),
});
export type Proc = z.infer<typeof procSchema>;

const jobSchema = z.object({
  id: z.string(),
  state: z.string(),
  name: z.string(),
  partition: z.string(),
  nodeCount: z.number(),
  nodeList: z.string(),
  elapsed: z.string(),
  timeLimit: z.string(),
  timeLeft: z.string(),
  /** Slurm time as ISO UTC (`2026-11-24T22:39:43Z`), or null when unknown. */
  start: z.string().nullable(),
  end: z.string().nullable(),
  reason: z.string(),
  gres: z.string(),
  /** Batch script path (`squeue %o`); null for interactive allocations. */
  script: z.string().nullable(),
  /** Submit directory (`squeue %Z`). */
  workDir: z.string().nullable(),
  gpus: z.array(gpuSchema),
  /** Process trees of this job on its nodes, from the last node read. */
  processes: z.array(procSchema),
  error: z.string().nullable(),
});
export type Job = z.infer<typeof jobSchema>;

const mountSchema = z.object({
  path: z.string(),
  /** Filesystem type from /proc/mounts; null when the path is not a mount point. */
  fsType: z.string().nullable(),
  /** Where the filesystem is mounted; differs from `path` when reached via symlinks. */
  mountPoint: z.string().nullable(),
  /**
   * ok: statfs answered; hang: statfs timed out; error: statfs failed; absent: not mounted;
   * unchecked: mounted, but the node had no writable temp dir for the check.
   */
  state: z.enum(["ok", "hang", "error", "absent", "unchecked"]),
  ms: z.number().nullable(),
  usedPercent: z.number().nullable(),
});
export type Mount = z.infer<typeof mountSchema>;

const nodeMountsSchema = z.object({
  node: z.string(),
  role: z.enum(["login", "compute"]),
  jobIds: z.array(z.string()),
  mounts: z.array(mountSchema),
  error: z.string().nullable(),
});
export type NodeMounts = z.infer<typeof nodeMountsSchema>;

/** One GPU compute process on a node, of any user (`GPUAPP` lines of procs.py). */
const gpuAppSchema = z.object({
  pid: z.number(),
  /** Login name of the owner; "?" when the node hides other users' processes. */
  user: z.string(),
  /** Owned by the account that the alias logs in as. */
  mine: z.boolean(),
  gpuMiB: z.number(),
  /** Slurm job from the process cgroup; null when unreadable. */
  jobId: z.string().nullable(),
  command: z.string(),
});
export type GpuApp = z.infer<typeof gpuAppSchema>;

/** What the last poll learned on one compute node, for the node board. */
const nodeReadSchema = z.object({
  node: z.string(),
  jobIds: z.array(z.string()),
  /** Why nvidia-smi did not run there (ssh failure, pause); null when it ran. */
  error: z.string().nullable(),
  /** nvidia-smi's error text or GPU rows with error values; null when clean. */
  gpuError: z.string().nullable(),
  /** GPU compute processes of every user; null when the list was not read. */
  gpuApps: z.array(gpuAppSchema).nullable(),
  /** Why the process list was not read; null when it was, or when the node gave nothing at all. */
  gpuAppsError: z.string().nullable(),
});
export type NodeRead = z.infer<typeof nodeReadSchema>;

const hostSchema = z.object({
  alias: z.string(),
  kind: z.enum(["cluster", "machine", "unknown"]),
  reachable: z.boolean(),
  error: z.string().nullable(),
  checkedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
  jobs: z.array(jobSchema),
  gpus: z.array(gpuSchema),
  /** Workspace filesystem report: the login node first, then job nodes. */
  mounts: z.array(nodeMountsSchema),
  /** GPU health and GPU processes per compute node of the running jobs. */
  nodeReads: z.array(nodeReadSchema),
  /** True while the host is paused and the data comes from an earlier poll. */
  stale: z.boolean(),
  /** When a paused host is polled again (penalty block or backoff). */
  retryAt: z.string().nullable(),
  /** Why background polling is off for this host's server; null when on. */
  backgroundOff: z.string().nullable(),
});
export type HostStatus = z.infer<typeof hostSchema>;

const snapshotSchema = z.object({
  hosts: z.array(hostSchema),
  refreshing: z.boolean(),
  /** Aliases being polled right now (full or single-host refresh). */
  refreshingAliases: z.array(z.string()),
  /** When the last manual refresh started; null before the first one. */
  lastRefreshAt: z.string().nullable(),
  /** Why the last refresh request did not run, e.g. no network. */
  notice: z.string().nullable(),
  /** Page auto-refresh interval in minutes; 0 turns the option off. */
  autoRefreshMinutes: z.number(),
  background: z.object({
    /** Interval in minutes; 0 when background polling is turned off. */
    minutes: z.number(),
    lastRunAt: z.string().nullable(),
    nextRunAt: z.string().nullable(),
    /** Why the next background run would not start now, e.g. on battery. */
    waiting: z.string().nullable(),
  }),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

/** The node board with the wait queue, for the Nodes view of the page. */
const boardViewSchema = z.object({
  nodes: z.array(boardNodeSchema),
  queue: z.array(waitEntrySchema),
  /** Titles of the threads named by reservations and queue entries, by thread id. */
  threadTitles: z.record(z.string(), z.string()),
});
export type BoardView = z.infer<typeof boardViewSchema>;

export const rpcContract = defineRpcContract({
  board: { input: z.null(), output: boardViewSchema },
  snapshot: { input: z.null(), output: snapshotSchema },
  refresh: { input: z.null(), output: snapshotSchema },
  /** The open page's timer: like refresh, but tripped servers stay off. */
  autoRefresh: { input: z.null(), output: snapshotSchema },
  refreshHost: { input: z.object({ alias: z.string().min(1).max(200) }).strict(), output: snapshotSchema },
});

const CHANGED = "gpu-monitor-changed";

const parsePaths = (value: string) =>
  value
    .split(",")
    .map((path) => path.trim())
    .filter((path) => path.startsWith("/"));
const MARKER = /^#\s*gpu-monitor\b/i;
const pluginDir = dirname(fileURLToPath(import.meta.url));

/** Aliases of `Host` blocks tagged with `# gpu-monitor`, following Include. */
async function discoverHosts(path: string, seen = new Set<string>()): Promise<string[]> {
  if (seen.has(path)) return [];
  seen.add(path);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const found: string[] = [];
  let current: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (MARKER.test(line)) {
      for (const alias of current) if (!found.includes(alias)) found.push(alias);
      continue;
    }
    const match = /^(\w+)\s*=?\s*(.*)$/.exec(line);
    if (match === null || line.startsWith("#")) continue;
    const key = match[1]!.toLowerCase();
    if (key === "host") {
      current = match[2]!.split(/\s+/).filter((alias) => alias !== "" && !/[*?!]/.test(alias));
    } else if (key === "match") {
      current = [];
    } else if (key === "include") {
      for (const pattern of match[2]!.split(/\s+/)) {
        // Globs are not expanded; plain file includes are enough here.
        if (/[*?]/.test(pattern)) continue;
        const target = pattern.startsWith("~")
          ? join(homedir(), pattern.slice(1))
          : isAbsolute(pattern)
            ? pattern
            : join(homedir(), ".ssh", pattern);
        for (const alias of await discoverHosts(target, seen)) {
          if (!found.includes(alias)) found.push(alias);
        }
      }
    }
  }
  return found;
}

/**
 * One multiplexed connection per login alias, shared by the collector and by
 * every compute-node hop. ZIH login sshd (OpenSSH 9.9) penalizes a source
 * address for connections dropped before login (PerSourcePenalties), and all
 * aliases reach ZIH from one address, so a master must outlive the longest
 * poll cycle: a new connection per cycle is what gets the address blocked.
 * ControlPath must stay short (macOS: 104 bytes).
 */
const mux = (persistSeconds: number) => [
  "-o",
  "ControlMaster=auto",
  "-o",
  "ControlPath=/tmp/bb-gpumon-%C",
  "-o",
  `ControlPersist=${persistSeconds}`,
];
const BASE = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10", "-T"];
/**
 * OpenSSH clients before 9.8 log the pre-banner refusal line only at debug
 * level ("debug1: kex_exchange_identification: banner line 0: Not allowed at
 * this time"); without it the error reads "Connection closed by remote host".
 * The stderr is parsed in memory only.
 */
const DIAG = ["-o", "LogLevel=DEBUG1"];
/** Host keys of compute nodes, kept apart from the user's known_hosts. */
const NODE_KNOWN_HOSTS = "/tmp/bb-gpumon-known_hosts";
/** ssh refused a node whose host key differs from the recorded one. */
const KEY_CHANGED = /Host key for \S+ has changed|REMOTE HOST IDENTIFICATION HAS CHANGED/;
function parseProcs(node: string, stdout: string): Array<Proc & { job: string }> {
  return stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((f) => f[0] === "PROC" && f.length >= 11)
    .map((f) => ({
      job: f[1]!,
      node,
      step: f[2]!,
      depth: Number(f[3]) || 0,
      count: Number(f[4]) || 1,
      pid: Number(f[5]) || 0,
      ageSeconds: Number(f[6]) || 0,
      gpuMiB: Number(f[7]) || 0,
      descendants: Number(f[8]) || 0,
      cwd: f[9] ?? "",
      command: f.slice(10).join(" "),
    }));
}

function runSsh(args: string[], stdin: string, timeoutMs: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
    // A Mac that idles to sleep in the middle of a login leaves an abandoned
    // connection, which ZIH sshd counts as a penalty. Hold an idle-sleep
    // assertion until this ssh exits.
    if (process.platform === "darwin" && child.pid !== undefined && args[0] !== "-G") {
      spawn("caffeinate", ["-i", "-w", String(child.pid)], { stdio: "ignore" }).on("error", () => {});
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      stderr += `\ntimed out after ${timeoutMs / 1000}s`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    // A child that exits before it reads stdin (ssh -G, a refused connection)
    // closes the pipe; without a listener that EPIPE is an uncaught exception.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

/**
 * The login stopped after the key was offered and timed out: sshd could not
 * check the key (home or authorized_keys unreadable on that machine). Every
 * such attempt is an abandoned connection that sshd penalizes.
 */
const isAuthHang = (stderr: string) =>
  /Offering public key|Authenticating to/.test(stderr) &&
  !/Authenticated to \S+ \((via proxy|\[)/.test(stderr) &&
  /timed out/.test(stderr);

/**
 * The server refused every key of this account: sshd's final
 * `user@host: Permission denied (publickey,...)`. An account problem (key
 * removed from authorized_keys, account locked or expired): the other
 * accounts on the same server still log in.
 */
const isKeyRefused = (stderr: string) =>
  /Permission denied \((?:publickey|gssapi|keyboard-interactive|password|hostbased)|Too many authentication failures/.test(stderr) &&
  !/Authenticated to \S+ \((via proxy|\[)/.test(stderr);

/** sshd PerSourcePenalties refusal: `kex_exchange_identification: banner line 0: Not allowed at this time`. */
const PENALTY = /Not allowed at this time/i;
/** OpenSSH lifts a PerSourcePenalties block after at most 10 minutes. */
const PENALTY_MS = 10 * 60_000;

// ssh's generic trailer hides the real cause on the line above it.
const NOISE = [/^debug\d?:/, /^Connection closed by UNKNOWN port/, /^Connection to UNKNOWN port \d+ timed out/, /^Pseudo-terminal will not be allocated/, /^Warning: Permanently added/, /^No Kerberos credentials available/];

const lastLines = (text: string) => {
  const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean);
  const useful = lines.filter((line) => !NOISE.some((pattern) => pattern.test(line)));
  if (useful.length > 0) return useful.slice(-2).join(" ");
  // Only debug output and generic trailers: name the step where it stopped.
  const step = [...lines].reverse().find((line) => /^debug\d?:/.test(line));
  const tail = lines.filter((line) => !/^debug\d?:/.test(line)).pop() ?? "connection failed";
  if (!step) return tail;
  const where = step.replace(/^debug\d?:\s*/, "").replace(/\s+SHA256:\S+.*$/, "").slice(0, 80);
  return `${/timed out/.test(tail) ? "connection timed out" : "connection closed"} at step: ${where}`;
};

const clock = (ms: number) => {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

/** Local date and time for CLI text: `2026-11-17 14:05`. */
const stamp = (iso: string) => {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock(date.getTime())}`;
};

const penaltyMessage = (until: number) =>
  `ZIH sshd temporarily blocks this source address (PerSourcePenalties, up to 10 min) — retry after ${clock(until)}`;

type Target = { alias: string; hostName: string; user: string | null; identityFiles: string[] };

/** Resolve an alias with `ssh -G` (local only, no connection). */
async function resolveTarget(alias: string, configArgs: string[]): Promise<Target | string> {
  const resolved = await runSsh([...configArgs, "-G", alias], "", 10_000);
  if (resolved.code !== 0) return lastLines(resolved.stderr) || "ssh -G failed";
  const target: Target = { alias, hostName: alias, user: null, identityFiles: [] };
  for (const line of resolved.stdout.split("\n")) {
    const [key, ...rest] = line.trim().split(" ");
    const value = rest.join(" ");
    if (key === "hostname") target.hostName = value;
    if (key === "user") target.user = value;
    if (key === "identityfile") target.identityFiles.push(value.replace(/^~/, homedir()));
  }
  return target;
}

/**
 * SSH options that reach a compute node through the login alias, with the
 * alias' user and keys. pam_slurm_adopt puts the session into the job's
 * extern step, which sees all of the job's GPUs.
 */
function nodeHopArgs(target: Target, configArgs: string[], persistSeconds: number, knownHosts: string): string[] {
  // The node connection is multiplexed too: one login per node and account,
  // reused by every later read, so regular reads open no new connections.
  const args = [
    ...mux(persistSeconds),
    ...BASE,
    ...DIAG,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
  ];
  args.push("-o", `UserKnownHostsFile=${knownHosts}`);
  if (target.user) args.push("-l", target.user);
  for (const file of target.identityFiles) args.push("-i", file);
  // %%C reaches the inner ssh as %C, so the hop reuses the alias' master.
  const proxy = ["ssh", ...configArgs, ...mux(persistSeconds), ...BASE, "-W", "%h:%p", target.alias]
    .map((part) => part.replace(/%C/g, "%%C"))
    .join(" ");
  args.push("-o", `ProxyCommand=${proxy}`);
  return args;
}

/**
 * Shell that prints one `MNT node path fstype state ms avail total` line per
 * path. A path counts as mounted only when it is a mount point in
 * /proc/mounts, or when its top-level symlinks point into a mount (Alpha:
 * /data/quokka/ws-db -> /mnt/quokka/...). Link targets are read with plain
 * `readlink`, which never touches the target filesystem. statfs runs in the background with all fds detached: a broken
 * Lustre mount leaves it in D state, which no signal (or `timeout`) can end,
 * so the script reports "hang" after 5 s and leaves the process behind.
 * The result goes through a file in /dev/shm (RAM), else /tmp: a full root
 * disk on a login node must not look like a hang. When neither takes a file,
 * the path is "unchecked".
 */
function mountSnippet(paths: string[]): string {
  const list = paths.map((path) => `'${path.replace(/'/g, "")}'`).join(" ");
  return `_mt=$(mktemp -d /dev/shm/.gpumon.XXXXXX 2>/dev/null || mktemp -d 2>/dev/null || echo /tmp/.gpumon.$$); mkdir -p "$_mt" 2>/dev/null
for p in ${list}; do
  r="$p"; t=$(awk -v m="$p" '$2==m{print $3; exit}' /proc/mounts)
  if [ -z "$t" ] && [ -d "$p" ]; then
    for c in "$p"/*; do
      [ -L "$c" ] || continue
      g=$(readlink "$c"); case "$g" in /*) ;; *) continue ;; esac
      mm=$(awk -v g="$g" '$2!="/" && (g==$2 || index(g, $2"/")==1) && length($2)>length(b) {b=$2; x=$3} END {if (b!="") print b, x}' /proc/mounts)
      if [ -n "$mm" ]; then r=\${mm% *}; t=\${mm##* }; break; fi
    done
  fi
  st=absent; o=""; s=$(date +%s%N); f="$_mt/$(basename "$p")"
  if [ -n "$t" ] && ! { : >"$f"; } 2>/dev/null; then st=unchecked
  elif [ -n "$t" ]; then
    ( stat -f -c '%a %b' "$r" >"$f" 2>/dev/null; echo "rc=$?" >>"$f" ) </dev/null >/dev/null 2>&1 &
    i=0; while [ $i -lt 50 ] && ! grep -q '^rc=' "$f" 2>/dev/null; do sleep 0.1; i=$((i+1)); done
    if ! grep -q '^rc=' "$f" 2>/dev/null; then st=hang
    elif grep -q '^rc=0$' "$f"; then st=ok; o=$(head -1 "$f")
    else st=error; fi
  fi
  printf 'MNT\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(hostname -s)" "$p" "\${t:--}" "$st" "$(( ($(date +%s%N)-s)/1000000 ))" "$o" "$r"
done
rm -rf "$_mt" 2>/dev/null
`;
}

function parseMounts(stdout: string): { node: string | null; mounts: Mount[] } {
  let node: string | null = null;
  const mounts: Mount[] = [];
  for (const line of stdout.split("\n")) {
    const f = line.split("\t");
    if (f[0] !== "MNT") continue;
    node = f[1] ?? node;
    const [avail, total] = (f[6] ?? "").split(" ").map(Number);
    const state = f[4];
    mounts.push({
      path: f[2] ?? "",
      fsType: f[3] && f[3] !== "-" ? f[3] : null,
      mountPoint: f[3] && f[3] !== "-" ? (f[7] ?? null) : null,
      state: state === "ok" || state === "hang" || state === "error" || state === "unchecked" ? state : "absent",
      ms: num(f[5]),
      usedPercent:
        avail !== undefined && total !== undefined && total > 0 && Number.isFinite(avail)
          ? Math.round((1 - avail / total) * 100)
          : null,
    });
  }
  return { node, mounts };
}

const num = (value: string | undefined) => {
  const parsed = Number(value);
  return value === undefined || value === "" || !Number.isFinite(parsed) ? null : parsed;
};
/** collect.sh runs squeue and sacct with TZ=UTC, so a zoneless Slurm time is UTC. */
const time = (value: string | undefined) =>
  value === undefined || value === "" || value === "N/A" || value === "Unknown"
    ? null
    : /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(value)
      ? `${value}Z`
      : value;

/** A job time for CLI and Telegram text: `2026-11-24 22:39 UTC`. */
const utcText = (iso: string | null, unknown = "?") =>
  iso === null ? unknown : iso.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d):\d\dZ$/, "$1 $2 UTC");

/** A host status as stored; `backgroundOff` is derived when a snapshot is served. */
type StoredStatus = Omit<HostStatus, "backgroundOff">;

type Parsed = Omit<HostStatus, "checkedAt" | "durationMs" | "mounts" | "nodeReads" | "stale" | "retryAt" | "backgroundOff"> & { nodesByJob: Record<string, string[]> };

function parseGpuCsv(node: string, stdout: string): Gpu[] {
  return stdout
    .split("\n")
    .map((line) => line.split(",").map((part) => part.trim()))
    .filter((f) => f.length >= 5 && /^\d+$/.test(f[0]!))
    .map((f) => ({
      node,
      index: Number(f[0]),
      name: f[1] ?? "",
      utilization: num(f[2]),
      memoryUsedMiB: num(f[3]),
      memoryTotalMiB: num(f[4]),
    }));
}

function parseOutput(alias: string, stdout: string): Parsed {
  const host: Parsed = {
    nodesByJob: {},
    alias,
    kind: "unknown",
    reachable: true,
    error: null,
    jobs: [],
    gpus: [],
  };
  const jobs = new Map<string, Job>();
  for (const line of stdout.split("\n")) {
    const f = line.split("\t");
    switch (f[0]) {
      case "MODE":
        host.kind = f[1] === "cluster" ? "cluster" : "machine";
        break;
      case "JOB": {
        const job: Job = {
          id: f[1] ?? "",
          state: f[2] ?? "",
          name: f[3] ?? "",
          partition: f[4] ?? "",
          nodeCount: num(f[5]) ?? 0,
          nodeList: f[6] ?? "",
          elapsed: f[7] ?? "",
          timeLimit: f[8] ?? "",
          timeLeft: f[9] ?? "",
          start: time(f[10]),
          end: time(f[11]),
          reason: f[12] ?? "",
          gres: f[13] ?? "",
          script: f[14] && f[14] !== "(null)" ? f[14] : null,
          workDir: f[15] && f[15] !== "(null)" ? f[15] : null,
          gpus: [],
          processes: [],
          error: null,
        };
        jobs.set(job.id, job);
        host.jobs.push(job);
        break;
      }
      case "GPU": {
        const gpu: Gpu = {
          node: f[2] ?? "",
          index: num(f[3]) ?? 0,
          name: f[4] ?? "",
          utilization: num(f[5]),
          memoryUsedMiB: num(f[6]),
          memoryTotalMiB: num(f[7]),
        };
        const job = jobs.get(f[1] ?? "");
        if (job) job.gpus.push(gpu);
        else host.gpus.push(gpu);
        break;
      }
      case "NODES": {
        const nodes = (f[2] ?? "").split(" ").filter(Boolean);
        if (nodes.length > 0) host.nodesByJob[f[1] ?? ""] = nodes;
        break;
      }
      case "ERR": {
        const job = jobs.get(f[1] ?? "");
        if (job) job.error = f[2] ?? "error";
        else host.error = f[2] ?? "error";
        break;
      }
    }
  }
  return host;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    notifyJobStarts: {
      type: "boolean",
      label: "Telegram notification when a job starts",
      description:
        "Send a Telegram message (via ~/.agents/clis/send-telegram) when a pending job starts running, seen by any poll.",
      default: true,
    },
    backgroundMinutes: {
      type: "number",
      label: "Background refresh interval (minutes)",
      description:
        "Poll all hosts this often even with the GPUs page closed (minimum 5). 0 turns background polling off. A server that fails twice in a row, or refuses with a penalty, drops out of background polling until you press Refresh.",
      default: 10,
    },
    backgroundOnlyOnAC: {
      type: "boolean",
      label: "Background refresh only on AC power",
      description: "Skip background polling while this computer runs on battery.",
      default: false,
    },
    autoRefreshMinutes: {
      type: "number",
      label: "Auto-refresh interval (minutes)",
      description:
        "While the GPUs page is open and visible, refresh this often (minimum 2). 0 removes the option. No polling happens with the page closed.",
      default: 5,
    },
    mountPaths: {
      type: "string",
      label: "Workspace filesystems",
      description: "Comma-separated mount points checked on the login node and every job node.",
      default: "/data/horse,/data/cat,/data/quokka",
    },
    sshConfigPath: {
      type: "string",
      label: "SSH config path",
      description: "Hosts with a `# gpu-monitor` comment in their Host block are monitored.",
      default: "~/.ssh/config",
    },
    alerts: {
      type: "boolean",
      label: "Alerts",
      description:
        "Send a Telegram message when a node of a holder job becomes degraded (the thread that reserved it is told too), when a holder job ends soon with running GPU processes, and when a host stays unreachable or comes back.",
      default: true,
    },
    holderWarnHours: {
      type: "number",
      label: "Holder end warning (hours)",
      description: "Flag a holder job on the node board, and alert when processes still run in it, this long before it ends. A job whose whole time limit is this short gets neither.",
      default: 6,
    },
    downAlertMinutes: {
      type: "number",
      label: "Unreachable host alert (minutes)",
      description: "Alert when a host has been unreachable for this long.",
      default: 20,
    },
    alertCooldownHours: {
      type: "number",
      label: "Alert cooldown (hours)",
      description: "Least time between two alerts for the same node, holder job or host.",
      default: 6,
    },
    idleConfirmMinutes: {
      type: "number",
      label: "Idle confirmation (minutes)",
      description:
        "A node is free only when two polls at least this far apart both found it idle, so a pipeline between two stages is not handed out. 0: free at the first idle poll.",
      default: 4,
    },
  });

  // Path installs run server.ts from the package root; built bundles run from dist/.
  const asset = (name: string) =>
    readFile(join(pluginDir, name), "utf8").catch(() => readFile(join(pluginDir, "..", name), "utf8"));
  const script = await asset("collect.sh");
  const procsScript = await asset("procs.py");
  // The last snapshot survives plugin reloads, so the page is not empty until
  // the next manual refresh.
  type Saved = { order: string[]; statuses: StoredStatus[]; lastRefreshAt: string | null };
  const saved = await bb.storage.kv.get<Saved>("snapshot");
  // Snapshots saved by older versions lack newer fields; fill them in.
  const upgrade = (status: StoredStatus): StoredStatus => ({
    ...status,
    nodeReads: status.nodeReads ?? [],
    jobs: status.jobs.map((job) => ({
      ...job,
      script: job.script ?? null,
      workDir: job.workDir ?? null,
      processes: job.processes ?? [],
    })),
  });
  const statuses = new Map<string, StoredStatus>(
    (saved?.statuses ?? []).map((status) => [status.alias, upgrade(status)]),
  );
  let order: string[] = saved?.order ?? [];
  let lastRefreshAt: string | null = saved?.lastRefreshAt ?? null;
  let notice: string | null = null;
  const readAutoRefresh = (value: number) => (value > 0 ? Math.max(2, Math.round(value)) : 0);
  let autoRefreshMinutes = readAutoRefresh((await settings.get()).autoRefreshMinutes);
  const readBackground = (value: number) => (value > 0 ? Math.max(5, Math.round(value)) : 0);
  let backgroundMinutes = readBackground((await settings.get()).backgroundMinutes);
  let backgroundOnlyOnAC = (await settings.get()).backgroundOnlyOnAC;
  /** Node board thresholds; a negative or non-numeric value falls back to the default. */
  const atLeastZero = (value: number, fallback: number) => (Number.isFinite(value) && value >= 0 ? value : fallback);
  const readBoardSettings = (value: Awaited<ReturnType<typeof settings.get>>) => ({
    alerts: value.alerts,
    holderWarnHours: atLeastZero(value.holderWarnHours, 6),
    downAlertMinutes: atLeastZero(value.downAlertMinutes, 20),
    alertCooldownHours: atLeastZero(value.alertCooldownHours, 6),
    idleConfirmMinutes: atLeastZero(value.idleConfirmMinutes, 4),
  });
  let boardSettings = readBoardSettings(await settings.get());
  settings.onChange?.((next) => {
    autoRefreshMinutes = readAutoRefresh(next.autoRefreshMinutes);
    backgroundMinutes = readBackground(next.backgroundMinutes);
    backgroundOnlyOnAC = next.backgroundOnlyOnAC;
    boardSettings = readBoardSettings(next);
    bb.realtime.publish(CHANGED, {});
  });
  let refreshing: Promise<void> | null = null;
  const inFlight = new Set<string>();
  /**
   * One queue per login server: every poll of a HostName, from a full or a
   * single-host refresh, waits for the previous one. Aliases of one server
   * never connect at the same time.
   */
  const serverQueues = new Map<string, Promise<unknown>>();
  function pollQueued(target: Target): Promise<PollOutcome> {
    inFlight.add(target.alias);
    bb.realtime.publish(CHANGED, { alias: target.alias });
    const previous = serverQueues.get(target.hostName) ?? Promise.resolve();
    const run = previous.then(() => pollHost(target)).finally(() => {
      inFlight.delete(target.alias);
      bb.realtime.publish(CHANGED, { alias: target.alias });
    });
    const tail = run.catch(() => {});
    serverQueues.set(target.hostName, tail);
    void tail.then(() => {
      if (serverQueues.get(target.hostName) === tail) serverQueues.delete(target.hostName);
    });
    return run;
  }
  /** Base of the exponential backoff after a failed connection. */
  const BACKOFF_BASE_MS = 120_000;

  const snapshot = (): Snapshot => ({
    hosts: order.map(
      (alias): StoredStatus =>
        statuses.get(alias) ?? {
          alias,
          kind: "unknown",
          reachable: false,
          error: null,
          checkedAt: null,
          durationMs: null,
          jobs: [],
          gpus: [],
          mounts: [],
          nodeReads: [],
          stale: false,
          retryAt: null,
        },
    ).map((status) => ({ ...status, backgroundOff: breakerReason(status.alias) })),
    refreshing: refreshing !== null,
    refreshingAliases: [...inFlight],
    lastRefreshAt,
    notice,
    autoRefreshMinutes,
    background: backgroundState(),
  });

  /**
   * Pauses. Keyed by login server (`HostName`, shared by every alias that
   * points to it): "penalty" (sshd refused this source address) and "backoff"
   * (a poll failed before any data). Keyed by alias (`alias:<name>`): "auth"
   * (the login hung after the key was offered; this account's home or
   * authorized_keys is unreadable on the ZIH side, other accounts still work).
   * Stored in kv so a plugin reload does not reconnect into a block.
   */
  type Gate = { until: number; kind: "penalty" | "backoff" | "auth"; message: string };
  const gates = new Map<string, Gate>(
    Object.entries((await bb.storage.kv.get<Record<string, Gate>>("gates")) ?? {}),
  );
  const failures = new Map<string, number>();
  const saveGates = async () => {
    for (const [key, gate] of gates) if (gate.until <= Date.now()) gates.delete(key);
    await bb.storage.kv.set("gates", Object.fromEntries(gates));
  };
  const openGate = (key: string) => {
    const gate = gates.get(key);
    return gate && gate.until > Date.now() ? gate : null;
  };

  /**
   * Sleep detection. The laptop that runs BB sleeps (lid closed, battery):
   * every master dies, and on wake, including short DarkWake maintenance
   * wakes, the network needs a few seconds. A poll in that window fails on the
   * local side (Mac -> jump host) and must neither count toward the backoff
   * nor be shown as a server problem. A heartbeat that fires much later than
   * scheduled means the machine was asleep.
   */
  const HEARTBEAT_MS = 5_000;
  // DarkWake maintenance wakes last 5-30 s: stay idle well past that.
  const WAKE_SETTLE_MS = 60_000;
  /** Which alerts went out (src/alerts.ts); declared here because a wake adjusts it. */
  let alertState: AlertState = (await bb.storage.kv.get<AlertState>("alertState")) ?? emptyAlertState();
  let lastBeat = Date.now();
  let lastWake = 0;
  function noteWake(now: number, sleptMs: number) {
    lastWake = now;
    // Time asleep is not time a host was seen unreachable.
    alertState = pauseDownClocks(alertState, sleptMs);
    void bb.storage.kv.set("alertState", alertState).catch(() => {});
    // Backoff gates came from failures caused by the sleep; penalty gates are
    // real sshd blocks and stay.
    for (const [key, gate] of gates) if (gate.kind === "backoff") gates.delete(key);
    // Account-level ("alias:") counters survive: a hung home stays hung.
    for (const key of failures.keys()) if (!key.startsWith("alias:") && !key.startsWith("node:")) failures.delete(key);
    void saveGates();
    bb.log.info(`woke after ${Math.round(sleptMs / 1000)} s asleep; next poll after ${WAKE_SETTLE_MS / 1000} s`);
  }
  const heartbeat = setInterval(() => {
    const now = Date.now();
    if (now - lastBeat > HEARTBEAT_MS * 6) noteWake(now, now - lastBeat);
    lastBeat = now;
  }, HEARTBEAT_MS);
  bb.onDispose(() => clearInterval(heartbeat));
  /** True right after a sleep, or when the heartbeat has not caught up yet. */
  const settling = () => {
    const now = Date.now();
    return now - lastBeat > HEARTBEAT_MS * 6 || now - lastWake < WAKE_SETTLE_MS;
  };
  /**
   * macOS only: is the machine fully awake, not in a DarkWake (no Graphics
   * capability) and not about to sleep with the lid closed? Both calls are
   * local and take a few milliseconds.
   */
  const fullyAwake = () => {
    if (process.platform !== "darwin") return true;
    const state = spawnSync("pmset", ["-g", "systemstate"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
    if (state !== "" && !/Capabilities are:.*\bGraphics\b/.test(state)) return false;
    const lid = spawnSync("ioreg", ["-r", "-k", "AppleClamshellState", "-d", "4"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
    return !(/"AppleClamshellState" = Yes/.test(lid) && /"AppleClamshellCausesSleep" = Yes/.test(lid));
  };
  /** Safe to open connections now: fully awake and online. */
  const canConnect = () => fullyAwake() && networkUp();

  /** Any routable local address (IPv4 or global IPv6)? */
  const networkUp = () =>
    Object.values(networkInterfaces())
      .flat()
      .some(
        (address) =>
          address !== undefined &&
          !address.internal &&
          (address.family === "IPv4" ? !address.address.startsWith("169.254.") : !address.address.startsWith("fe80")),
      );

  let configArgs: string[] = [];
  // Masters stay 30 min after the last use, so repeated refreshes reuse them.
  const persistSeconds = () => 1800;

  /** Keep the last known data, marked stale, with the reason and retry time. */
  function markPaused(alias: string, gate: Gate) {
    const previous = statuses.get(alias);
    statuses.set(alias, {
      alias,
      kind: previous?.kind ?? "unknown",
      reachable: previous?.reachable ?? false,
      checkedAt: previous?.checkedAt ?? null,
      durationMs: previous?.durationMs ?? null,
      jobs: previous?.jobs ?? [],
      gpus: previous?.gpus ?? [],
      mounts: previous?.mounts ?? [],
      nodeReads: previous?.nodeReads ?? [],
      error: gate.message,
      stale: true,
      retryAt: new Date(gate.until).toISOString(),
    });
    bb.realtime.publish(CHANGED, { alias });
  }

  /**
   * Telegram notification when a job starts: a job that was PENDING at the
   * last clean poll of this alias and now holds nodes, or a job that appeared
   * already running since then. The first poll of an alias only records the
   * baseline. Each job is announced once.
   */
  const TELEGRAM_CLI = join(
    process.env.AGENTS_HOME ?? join(homedir(), ".agents"),
    "clis",
    "send-telegram",
    "send_telegram",
    "cli.py",
  );
  type JobStates = Record<string, Record<string, string>>;
  const jobStates: JobStates = (await bb.storage.kv.get<JobStates>("jobStates")) ?? {};
  const announced: string[] = (await bb.storage.kv.get<string[]>("announcedStarts")) ?? [];

  async function noteJobStarts(alias: string, jobs: Job[]) {
    const before = jobStates[alias];
    jobStates[alias] = Object.fromEntries(jobs.map((job) => [job.id, job.state]));
    const started =
      before === undefined
        ? []
        : jobs.filter(
            (job) =>
              job.state !== "PENDING" &&
              (before[job.id] === "PENDING" || before[job.id] === undefined) &&
              !announced.includes(`${alias}:${job.id}`),
          );
    for (const job of started) announced.push(`${alias}:${job.id}`);
    announced.splice(0, Math.max(0, announced.length - 1000));
    await bb.storage.kv.set("jobStates", jobStates);
    await bb.storage.kv.set("announcedStarts", announced);
    if (started.length === 0 || !(await settings.get()).notifyJobStarts) return;
    await sendTelegram(formatStarts(alias, started));
  }

  function formatStarts(alias: string, jobs: Job[]): string {
    const shown = jobs.slice(0, 10);
    const blocks = shown.map((job) =>
      [
        `${job.name} (#${job.id}) · ${job.partition} · ${job.state}`,
        `Nodes: ${job.nodeCount}${job.nodeList ? ` (${job.nodeList})` : ""}${job.gres ? ` · ${job.gres.replace(/^gres\//, "")} per node` : ""}`,
        `Started: ${utcText(job.start)} · ends ${utcText(job.end)} (limit ${job.timeLimit})`,
        job.script ? `Script: ${job.script}` : job.workDir ? `Submitted from: ${job.workDir}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    const head = jobs.length === 1 ? `🚀 Job started on ${alias}` : `🚀 ${jobs.length} jobs started on ${alias}`;
    const more = jobs.length > shown.length ? `\n\n…and ${jobs.length - shown.length} more` : "";
    return `${head}\n\n${blocks.join("\n\n")}${more}`;
  }

  /** One send per event, no retries (see the telegram-notification skill). */
  function sendTelegram(message: string, what = "job start notification"): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn("python3", [TELEGRAM_CLI, "send", "--message", message], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      const done = (code: number | null) => {
        clearTimeout(timer);
        const text = out.trim();
        if (code === 0 && /Notification sent/.test(text)) bb.log.info(`telegram: ${what} sent`);
        else bb.log.warn(`telegram: ${what} not sent (${text || `exit ${code}`})`);
        resolve();
      };
      child.on("error", (error) => {
        out += error.message;
        done(-1);
      });
      child.on("close", done);
    });
  }

  /** What one poll did; background polling feeds this into the breaker. */
  type PollOutcome = "ok" | "paused" | "skipped" | "local" | "penalty" | "auth" | "failed";

  async function pollHost(target: Target): Promise<PollOutcome> {
    const { alias, hostName } = target;
    const paused = openGate(hostName) ?? openGate(`alias:${alias}`);
    if (paused) {
      markPaused(alias, paused);
      return "paused";
    }
    // Aliases of one server run in sequence; the machine may start to sleep
    // between them. Do not start a login that sleep would abandon.
    if (!canConnect()) {
      bb.log.info(`poll ${alias} skipped: not fully awake`);
      return "skipped";
    }
    const started = Date.now();
    const paths = parsePaths((await settings.get()).mountPaths);
    bb.log.info(`poll ${alias} (${hostName})`);
    // No retry on failure: every abandoned connection adds to the sshd
    // penalty. The backoff below decides when to try again.
    const result = await runSsh(
      [...configArgs, ...mux(persistSeconds()), ...BASE, ...DIAG, alias, "bash -s"],
      `${mountSnippet(paths)}\n${script}`,
      90_000,
    );
    if (PENALTY.test(result.stderr)) {
      const until = Date.now() + PENALTY_MS;
      const gate: Gate = { until, kind: "penalty", message: penaltyMessage(until) };
      gates.set(hostName, gate);
      await saveGates();
      bb.log.warn(`${hostName} refuses connections (PerSourcePenalties); paused until ${clock(until)}`);
      markPaused(alias, gate);
      return "penalty";
    }
    const { nodesByJob, ...parsed } = parseOutput(alias, result.stdout);
    const noOutput = !result.stdout.includes("MODE\t");
    if (noOutput && (lastWake >= started || settling() || !networkUp())) {
      // The poll overlapped a sleep or ran without network: a local failure.
      // Keep the last data and try again on the next cycle, without backoff.
      const previous = statuses.get(alias);
      if (previous) {
        statuses.set(alias, {
          ...previous,
          stale: true,
          retryAt: null,
          error: "Connection lost while this computer was asleep or offline — reconnecting on the next poll",
        });
        bb.realtime.publish(CHANGED, { alias });
      }
      bb.log.info(`poll ${alias} interrupted by sleep or missing network; not counted`);
      return "local";
    }
    // A login that hangs at the key check, or a key the server refuses, is a
    // problem of this account only: pause the alias, not the server, so the
    // other accounts on the same server keep being polled. Each hung or
    // refused login also counts against the shared source address in ZIH
    // sshd, so back off this account for a long time.
    const accountProblem = !noOutput
      ? null
      : isAuthHang(result.stderr)
        ? "hang"
        : isKeyRefused(result.stderr)
          ? "refused"
          : null;
    if (accountProblem) {
      const key = `alias:${alias}`;
      const count = (failures.get(key) ?? 0) + 1;
      failures.set(key, count);
      const until = Date.now() + Math.min(30 * 60_000 * 2 ** (count - 1), 4 * 3600_000);
      const user = target.user ?? "this account";
      const gate: Gate = {
        until,
        kind: "auth",
        message:
          accountProblem === "hang"
            ? `login as ${user} hangs after the key is offered (ZIH cannot read this account's home or authorized_keys; other accounts are not affected) — paused until ${clock(until)}`
            : `login as ${user} refused: the server does not accept this account's key (Permission denied; other accounts are not affected). After the key is fixed, run \`bb gpu-monitor resume ${alias}\` — paused until ${clock(until)}`,
      };
      gates.set(key, gate);
      await saveGates();
      bb.log.warn(
        `${alias}: ${accountProblem === "hang" ? "login hangs at key check" : "key refused"}; paused until ${clock(until)}`,
      );
      markPaused(alias, gate);
      return "auth";
    }
    if (noOutput) {
      // No data at all: likely a connect-phase failure. Give the server a
      // rest instead of reconnecting on the very next cycle.
      const count = (failures.get(hostName) ?? 0) + 1;
      failures.set(hostName, count);
      const until = Date.now() + Math.min(BACKOFF_BASE_MS * 2 ** count, 30 * 60_000);
      const reason = lastLines(result.stderr) || `ssh exited with ${result.code}`;
      const gate: Gate = { until, kind: "backoff", message: `${reason} — next attempt after ${clock(until)}` };
      gates.set(hostName, gate);
      await saveGates();
      const previous = statuses.get(alias);
      statuses.set(alias, {
        ...parsed,
        kind: previous?.kind ?? "unknown",
        reachable: false,
        error: gate.message,
        mounts: [],
        nodeReads: [],
        checkedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        stale: false,
        retryAt: new Date(until).toISOString(),
      });
      bb.realtime.publish(CHANGED, { alias });
      return "failed";
    }
    const aliasKey = `alias:${alias}`;
    // Both counters go: `||` would skip the alias counter after a server one.
    const hadFailures = [failures.delete(hostName), failures.delete(aliasKey)].some(Boolean);
    if (hadFailures || gates.has(hostName) || gates.has(aliasKey)) {
      gates.delete(hostName);
      gates.delete(aliasKey);
      await saveGates();
    }
    if (result.code !== 0) parsed.error = lastLines(result.stderr) || `ssh exited with ${result.code}`;
    const login = parseMounts(result.stdout);
    const mounts: NodeMounts[] =
      login.mounts.length > 0
        ? [{ node: login.node ?? "login", role: "login", jobIds: [], mounts: login.mounts, error: null }]
        : [];
    const nodes = await readNodes(target, parsed.jobs, nodesByJob, paths);
    mounts.push(...nodes.map((node) => node.mounts));
    const previous = statuses.get(alias);
    statuses.set(alias, {
      ...parsed,
      mounts,
      nodeReads: nodes.map((node) => node.read),
      kind: parsed.kind === "unknown" ? (previous?.kind ?? "unknown") : parsed.kind,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      stale: false,
      retryAt: null,
    });
    bb.realtime.publish(CHANGED, { alias });
    bb.log.info(`poll ${alias} done in ${Date.now() - started} ms`);
    // Only a clean queue read may move the baseline: a failed squeue looks
    // like an empty queue and would make every running job look new.
    if (result.code === 0 && parsed.error === null) await noteJobStarts(alias, parsed.jobs);
    return "ok";
  }

  /**
   * One ssh per compute node of the running jobs, in parallel: nvidia-smi
   * for the job GPUs and the workspace mount check. Returns the mount report
   * and, for the node board, GPU health and the GPU processes of every user.
   * The hops ride the alias' master; a refusal here comes from the compute
   * node (source: the login node), so the pause is keyed by the node name.
   */
  async function readNodes(
    target: Target,
    jobs: Job[],
    nodesByJob: Record<string, string[]>,
    paths: string[],
  ): Promise<Array<{ mounts: NodeMounts; read: NodeRead }>> {
    const jobsByNode = new Map<string, Job[]>();
    for (const job of jobs) {
      for (const node of nodesByJob[job.id] ?? []) jobsByNode.set(node, [...(jobsByNode.get(node) ?? []), job]);
    }
    if (jobsByNode.size === 0) return [];
    const hop = nodeHopArgs(target, configArgs, persistSeconds(), NODE_KNOWN_HOSTS);
    // Process trees run on the system python, so a module that the login
    // shell loads cannot break them.
    const command = `${NODE_QUERY}; ${mountSnippet(paths)}
{ [ -x /usr/bin/python3 ] && /usr/bin/python3 - || python3 -; } <<'GPUMON_PY'
${procsScript}
GPUMON_PY
`;
    const errors = new Map<Job, string[]>();
    let gatesChanged = false;
    const reports = await Promise.all(
      [...jobsByNode].map(async ([node, nodeJobs]): Promise<{ mounts: NodeMounts; read: NodeRead }> => {
        const base = { node, role: "compute" as const, jobIds: nodeJobs.map((job) => job.id) };
        const key = `node:${target.hostName}:${node}`;
        const paused = openGate(key);
        let out = paused ? null : await runSsh([...hop, node, command], "", 45_000);
        if (out && KEY_CHANGED.test(out.stderr)) {
          // Compute nodes get reinstalled with new host keys. They are reached
          // only through the authenticated login hop, so forget the old key
          // and connect once more.
          bb.log.info(`${node}: host key changed, replacing it in ${NODE_KNOWN_HOSTS}`);
          spawnSync("ssh-keygen", ["-R", node, "-f", NODE_KNOWN_HOSTS], { stdio: "ignore" });
          out = await runSsh([...hop, node, command], "", 45_000);
        }
        let failure: string | null = paused?.message ?? null;
        if (out && PENALTY.test(out.stderr)) {
          const until = Date.now() + PENALTY_MS;
          gates.set(key, { until, kind: "penalty", message: penaltyMessage(until) });
          gatesChanged = true;
          failure = penaltyMessage(until);
        } else if (out && !out.stdout.includes("MNT\t") && isAuthHang(out.stderr)) {
          // The node cannot check the key (typically a hung /home there).
          // The penalty for each abandoned login lands on the login node's
          // address, which every ZIH user on that login node shares.
          const count = (failures.get(key) ?? 0) + 1;
          failures.set(key, count);
          const until = Date.now() + Math.min(30 * 60_000 * 2 ** (count - 1), 4 * 3600_000);
          const message = `login on ${node} hangs after the key is offered (likely an unreadable /home on this node) — skipped until ${clock(until)}`;
          gates.set(key, { until, kind: "auth", message });
          gatesChanged = true;
          failure = message;
        } else if (out && out.stdout.includes("MNT\t")) {
          failures.delete(key);
        }
        const smi = out && !failure ? parseSmi(out.stdout) : { ran: false, error: null };
        const gpus = out && !failure ? parseGpuCsv(node, out.stdout) : [];
        // No GPU rows: nvidia-smi says why when it ran; otherwise the hop failed.
        if (out && !failure && gpus.length === 0) {
          failure = smi.ran ? (smi.error ?? "no GPUs reported") : lastLines(out.stderr) || "no GPUs reported";
        }
        for (const job of nodeJobs) {
          // A shared node reports every GPU it can see; keep them on the first job only.
          if (job === nodeJobs[0]) job.gpus.push(...gpus);
          if (failure) errors.set(job, [...(errors.get(job) ?? []), `${node}: ${failure}`]);
        }
        const mounts = out && !paused ? parseMounts(out.stdout).mounts : [];
        // Each PROC line names its job, so shared nodes split correctly.
        if (out && !paused) {
          for (const { job: jobId, ...proc } of parseProcs(node, out.stdout)) {
            nodeJobs.find((job) => job.id === jobId)?.processes.push(proc);
          }
        }
        const apps = out && smi.ran ? parseGpuApps(out.stdout) : { apps: null, error: null };
        const read: NodeRead = {
          node,
          jobIds: base.jobIds,
          error: smi.ran ? null : (failure ?? "nvidia-smi did not run"),
          gpuError: smi.error,
          gpuApps: apps.apps,
          gpuAppsError: apps.error,
        };
        return { mounts: { ...base, mounts, error: mounts.length === 0 ? failure ?? "no mount report" : null }, read };
      }),
    );
    if (gatesChanged) await saveGates();
    for (const [job, list] of errors) job.error = [...new Set(list)].join("; ");
    return reports;
  }

  /** Why a refresh cannot connect now, or null when it can. */
  function blockedReason(): string | null {
    if (canConnect()) return null;
    return !networkUp()
      ? "Not refreshed: this computer has no network."
      : "Not refreshed: this computer is asleep or its lid is closed.";
  }

  /** Read settings and the tagged aliases from the SSH config (local only). */
  async function loadHosts() {
    const current = await settings.get();
    const raw = current.sshConfigPath.trim() || "~/.ssh/config";
    const path = raw.startsWith("~") ? join(homedir(), raw.slice(1)) : raw;
    configArgs = path === join(homedir(), ".ssh", "config") ? [] : ["-F", path];
    order = await discoverHosts(path);
    for (const alias of statuses.keys()) if (!order.includes(alias)) statuses.delete(alias);
  }

  /** Resolve an alias; on failure record the error as its status. */
  async function targetFor(alias: string): Promise<Target | null> {
    const target = await resolveTarget(alias, configArgs);
    if (typeof target !== "string") return target;
    statuses.set(alias, {
      ...(statuses.get(alias) ?? { kind: "unknown", checkedAt: null, durationMs: null, jobs: [], gpus: [], mounts: [], nodeReads: [] }),
      alias,
      reachable: false,
      error: target,
      stale: false,
      retryAt: null,
    });
    return null;
  }

  /**
   * The node board (src/board.ts) is derived from the snapshot on demand. What
   * is stored: reservations, the wait queue, the start of each node's idle
   * streak, and which alerts went out. After every poll, `boardCycle` drops
   * dead reservations, hands free nodes to the queue and raises alerts.
   */
  const kvSet = (key: string, value: unknown) =>
    bb.storage.kv.set(key, value).catch((error: unknown) => bb.log.warn(`could not save ${key}: ${String(error)}`));
  let reservations: Reservation[] = (await bb.storage.kv.get<Reservation[]>("reservations")) ?? [];
  const waitQueue = (await bb.storage.kv.get<{ seq: number; entries: WaitEntry[] }>("queue")) ?? { seq: 0, entries: [] };
  // An entry whose hand-off was on its way when the plugin stopped may have
  // been told already: drop it rather than tell the thread twice.
  waitQueue.entries = waitQueue.entries.filter((entry) => !entry.offered);
  let idleSince: Record<string, string> = (await bb.storage.kv.get<Record<string, string>>("idleSince")) ?? {};
  /** Node data older than two background intervals is stale; stale nodes are never free. */
  const staleMs = () => Math.max(20, backgroundMinutes * 2 + 2) * 60_000;
  /** What reservations need to know about each node name. */
  const statesOf = (nodes: BoardNode[], now: number) => nodeStates(snapshot().hosts, nodes, { now, staleMs: staleMs() });
  const board = (now = Date.now()) =>
    buildBoard(snapshot().hosts, {
      now,
      holderWarnHours: boardSettings.holderWarnHours,
      staleMs: staleMs(),
      idleConfirmMs: boardSettings.idleConfirmMinutes * 60_000,
      idleSince,
      reservations,
    });
  const saveReservations = async () => {
    await kvSet("reservations", reservations);
    bb.realtime.publish(CHANGED, {});
  };
  const saveQueue = async () => {
    await kvSet("queue", waitQueue);
    bb.realtime.publish(CHANGED, {});
  };

  /** Start a turn in the thread, or queue the message when it is running. */
  const tellThread = async (threadId: string, text: string) => {
    await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
  };
  /** The thread, or null when it does not exist or cannot be read. */
  const findThread = async (threadId: string) => {
    try {
      return await bb.sdk.threads.get({ threadId });
    } catch {
      return null;
    }
  };

  /** Thread titles for reservations and queue entries; a thread that cannot be read has none. */
  const titleCache = new Map<string, { title: string | null; at: number }>();
  async function threadTitles(ids: Array<string | null | undefined>): Promise<Record<string, string>> {
    const titles: Record<string, string> = {};
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        if (!id) return;
        let cached = titleCache.get(id);
        if (!cached || Date.now() - cached.at > 60_000) {
          const thread = await findThread(id);
          cached = { title: thread?.title ?? thread?.titleFallback ?? null, at: Date.now() };
          titleCache.set(id, cached);
        }
        if (cached.title) titles[id] = cached.title;
      }),
    );
    return titles;
  }

  /**
   * Alerts (src/alerts.ts). The state moves on even with alerts turned off,
   * so turning them on later does not replay what already happened.
   */
  async function runAlerts(now: number) {
    const result = evaluateAlerts({
      hosts: snapshot().hosts,
      nodes: board(now),
      state: alertState,
      now,
      downAlertMs: boardSettings.downAlertMinutes * 60_000,
      cooldownMs: boardSettings.alertCooldownHours * 3600_000,
    });
    const changed = JSON.stringify(result.state) !== JSON.stringify(alertState);
    alertState = result.state;
    if (changed) await kvSet("alertState", alertState);
    if (!boardSettings.alerts) return;
    for (const message of result.telegram) await sendTelegram(message, "alert");
    for (const { threadId, text } of result.threads) {
      await tellThread(threadId, text).catch((error: unknown) =>
        bb.log.warn(`could not tell ${threadId} about its degraded node: ${String(error)}`),
      );
    }
  }

  async function runBoardCycle() {
    const now = Date.now();
    let nodes = board(now);
    idleSince = idleStreaks(nodes);
    await kvSet("idleSince", idleSince);
    const { kept, dropped } = prune(reservations, statesOf(nodes, now), now);
    if (dropped.length > 0) {
      reservations = kept;
      await saveReservations();
      bb.log.info(`reservations ended: ${dropped.map((entry) => `${entry.node} (${entry.threadId ?? "manual"})`).join(", ")}`);
    }
    // Built again after the awaits above: a `reserve` may have come in between.
    nodes = board(now);
    for (const { entry, node } of assignNodes(waitQueue.entries, nodes, now)) {
      // An earlier hand-off of this loop awaited: `unwait` may have removed the entry.
      const queued = waitQueue.entries.find((waiting) => waiting.id === entry.id);
      if (!queued) continue;
      const result = reserve(
        reservations,
        { node: node.node, threadId: entry.threadId, note: entry.note, hours: GRACE_MINUTES / 60, source: "queue", now },
        statesOf(nodes, now),
      );
      if (!result.ok) continue;
      // The entry stays in the queue, marked, while the message is on its way,
      // so `wait` and `unwait` still see it. Stored first: after a reload in
      // between, the marked entry is dropped rather than told twice.
      reservations = result.list;
      queued.offered = node.node;
      await saveReservations();
      await saveQueue();
      let failure: string | null = null;
      try {
        await tellThread(entry.threadId, handoffMessage(node, entry));
      } catch (error) {
        failure = String(error);
      }
      if (failure === null) {
        waitQueue.entries = waitQueue.entries.filter((waiting) => waiting.id !== entry.id);
        bb.log.info(`queue: ${node.node} reserved for ${entry.threadId} (${entry.id})`);
      } else {
        // The thread was not told: give the node back and try again later.
        reservations = reservations.filter(
          (held) => !(held.node === node.node && held.threadId === entry.threadId && held.source === "queue"),
        );
        queued.offered = null;
        queued.failures += 1;
        queued.retryAt = new Date(Date.now() + RETRY_MINUTES * 60_000).toISOString();
        const gaveUp = queued.failures >= MAX_FAILURES;
        if (gaveUp) waitQueue.entries = waitQueue.entries.filter((waiting) => waiting.id !== entry.id);
        bb.log.warn(
          `queue: could not message ${entry.threadId} (${entry.id}): ${failure}${gaveUp ? ` — entry dropped after ${MAX_FAILURES} attempts` : ""}`,
        );
      }
      await saveReservations();
      await saveQueue();
    }
    await runAlerts(now);
    bb.realtime.publish(CHANGED, {});
  }
  /** Board work runs one at a time: a poll's cycle, or the alert timer between polls. */
  let boardWork: Promise<void> = Promise.resolve();
  const queueBoardWork = (work: () => Promise<void>) => {
    boardWork = boardWork.then(work).catch((error: unknown) => bb.log.error(`node board: ${String(error)}`));
    return boardWork;
  };
  const boardCycle = () => queueBoardWork(runBoardCycle);

  async function saveSnapshot() {
    await bb.storage.kv
      .set("snapshot", { order, statuses: order.flatMap((alias) => statuses.get(alias) ?? []), lastRefreshAt })
      .catch((error: unknown) => bb.log.warn(`could not save snapshot: ${String(error)}`));
    bb.realtime.publish(CHANGED, {});
    await boardCycle();
  }

  /**
   * "manual": Refresh button or CLI; re-arms background polling for every
   * server it polls. "page": the open page's auto-refresh timer; skips
   * servers whose background breaker is tripped and leaves breakers alone.
   */
  function refresh(origin: "manual" | "page" = "manual"): Promise<void> {
    if (refreshing) return refreshing;
    notice = blockedReason();
    if (notice) {
      bb.log.info(notice);
      bb.realtime.publish(CHANGED, {});
      return Promise.resolve();
    }
    lastRefreshAt = new Date().toISOString();
    bb.log.info(`refresh (${origin})`);
    refreshing = (async () => {
      await loadHosts();
      bb.realtime.publish(CHANGED, {});
      const targets = (await Promise.all(order.map((alias) => targetFor(alias)))).filter(
        (target): target is Target => target !== null,
      );
      // A manual refresh is the user's go-ahead: it re-arms background polling.
      if (origin === "manual") resetBreakers(targets.map((target) => target.hostName));
      const wanted = targets.filter(
        (target) => !inFlight.has(target.alias) && (origin === "manual" || !breakers.get(target.hostName)?.reason),
      );
      // Aliases that share a HostName queue on one server; servers run in parallel.
      await Promise.all(wanted.map((target) => pollQueued(target)));
    })().finally(async () => {
      refreshing = null;
      await saveSnapshot();
    });
    return refreshing;
  }

  /** Poll one alias only. Returns an error message when it cannot run. */
  async function refreshOne(alias: string): Promise<string | null> {
    notice = blockedReason();
    if (notice) {
      bb.realtime.publish(CHANGED, {});
      return notice;
    }
    await loadHosts();
    if (!order.includes(alias)) return `${alias} is not tagged with \`# gpu-monitor\` in the SSH config.`;
    if (inFlight.has(alias)) return null;
    const target = await targetFor(alias);
    if (target) {
      bb.log.info(`refresh ${alias} (manual)`);
      resetBreakers([target.hostName]);
      await pollQueued(target);
    }
    await saveSnapshot();
    return null;
  }

  /**
   * Background polling, guarded by a breaker per login server (HostName).
   * A penalty refusal trips it at once; two failed background polls in a row
   * trip it too. A tripped server is left alone by background polling until
   * the user refreshes it by hand (whole page or its card), so an unknown
   * failure cannot repeat unattended for hours. Hung accounts and nodes keep
   * their own long pauses and do not trip the server.
   */
  type Breaker = { failures: number; reason: string | null; since: string | null; aliases: string[] };
  const breakers = new Map<string, Breaker>(
    Object.entries((await bb.storage.kv.get<Record<string, Breaker>>("breakers")) ?? {}),
  );
  const saveBreakers = () =>
    bb.storage.kv
      .set("breakers", Object.fromEntries(breakers))
      .catch((error: unknown) => bb.log.warn(`could not save breakers: ${String(error)}`));
  function resetBreakers(hostNames: string[]) {
    let changed = false;
    for (const name of hostNames) changed = breakers.delete(name) || changed;
    if (changed) void saveBreakers();
  }
  function breakerReason(alias: string): string | null {
    for (const breaker of breakers.values()) {
      if (breaker.reason && breaker.aliases.includes(alias)) {
        return `${breaker.reason} (since ${breaker.since ? clock(Date.parse(breaker.since)) : "?"}) — press refresh to turn background polling back on`;
      }
    }
    return null;
  }
  function trip(hostName: string, aliases: string[], reason: string) {
    breakers.set(hostName, { failures: 0, reason, since: new Date().toISOString(), aliases });
    bb.log.warn(`background polling off for ${hostName}: ${reason}`);
  }

  const onBattery = () =>
    process.platform === "darwin" &&
    /Now drawing from 'Battery Power'/.test(
      spawnSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 3000 }).stdout ?? "",
    );
  /** Why background polling would not start now; null when it can. */
  function backgroundWaiting(): string | null {
    if (backgroundMinutes === 0) return "turned off";
    if (!networkUp()) return "no network";
    if (settling()) return "this computer just woke up";
    if (!fullyAwake()) return "this computer is asleep or its lid is closed";
    if (backgroundOnlyOnAC && onBattery()) return "on battery";
    return null;
  }
  let backgroundLastRunAt: string | null = null;
  let backgroundWaitingNow: string | null = backgroundMinutes === 0 ? "turned off" : null;
  function backgroundState() {
    const last = Math.max(
      lastRefreshAt ? Date.parse(lastRefreshAt) : 0,
      backgroundLastRunAt ? Date.parse(backgroundLastRunAt) : 0,
    );
    return {
      minutes: backgroundMinutes,
      lastRunAt: backgroundLastRunAt,
      nextRunAt:
        backgroundMinutes === 0 ? null : new Date(Math.max(Date.now(), last + backgroundMinutes * 60_000)).toISOString(),
      waiting: backgroundWaitingNow,
    };
  }

  async function backgroundRun() {
    // Poll through the normal refresh path; only servers whose breaker is
    // armed take part, and outcomes feed the breaker.
    if (refreshing || inFlight.size > 0) return;
    const now = new Date().toISOString();
    backgroundLastRunAt = now;
    lastRefreshAt = now;
    notice = null;
    refreshing = (async () => {
      await loadHosts();
      const targets = (await Promise.all(order.map((alias) => targetFor(alias)))).filter(
        (target): target is Target => target !== null,
      );
      const groups = new Map<string, Target[]>();
      for (const target of targets) groups.set(target.hostName, [...(groups.get(target.hostName) ?? []), target]);
      await Promise.all(
        [...groups].map(async ([hostName, group]) => {
          if (breakers.get(hostName)?.reason) return;
          const aliases = group.map((target) => target.alias);
          for (const target of group) {
            if (backgroundWaiting()) return;
            const outcome = await pollQueued(target);
            const breaker = breakers.get(hostName) ?? { failures: 0, reason: null, since: null, aliases };
            if (outcome === "penalty") {
              trip(hostName, aliases, "ZIH sshd refused this address (PerSourcePenalties)");
              return;
            }
            if (outcome === "failed") {
              breaker.failures += 1;
              breakers.set(hostName, breaker);
              if (breaker.failures >= 2) {
                const error = (statuses.get(target.alias)?.error ?? "connection failed").replace(/ — next attempt after \d\d:\d\d$/, "");
                trip(hostName, aliases, `${breaker.failures} failed background polls in a row: ${error}`);
                return;
              }
            } else if (outcome === "ok") {
              breakers.delete(hostName);
            }
          }
        }),
      );
    })().finally(async () => {
      refreshing = null;
      await saveBreakers();
      await saveSnapshot();
    });
    await refreshing;
  }

  bb.background.service("background-refresh", {
    async start(signal) {
      const pause = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      while (!signal.aborted) {
        await pause(30_000);
        if (signal.aborted) return;
        // A host passes the "unreachable for N minutes" mark between polls,
        // also when its server dropped out of background polling. Not right
        // after a sleep: the clocks are corrected first (noteWake).
        if (!settling()) void queueBoardWork(() => runAlerts(Date.now()));
        const waiting = backgroundWaiting();
        if (waiting !== backgroundWaitingNow) {
          backgroundWaitingNow = waiting;
          bb.realtime.publish(CHANGED, {});
        }
        if (waiting || refreshing || inFlight.size > 0) continue;
        // Any recent refresh, manual or from the open page, counts.
        const last = Math.max(
          lastRefreshAt ? Date.parse(lastRefreshAt) : 0,
          backgroundLastRunAt ? Date.parse(backgroundLastRunAt) : 0,
        );
        if (Date.now() - last < backgroundMinutes * 60_000) continue;
        bb.log.info("background refresh");
        // Do not hold shutdown for an in-flight poll; its ssh calls time out on their own.
        await Promise.race([
          backgroundRun().catch((error: unknown) => bb.log.error(`background refresh failed: ${String(error)}`)),
          aborted,
        ]);
      }
    },
  });

  bb.rpc.register(rpcContract, {
    board: async () => {
      const nodes = board();
      const threadIds = [...nodes.map((node) => node.reservation?.threadId), ...waitQueue.entries.map((entry) => entry.threadId)];
      return { nodes, queue: waitQueue.entries, threadTitles: await threadTitles(threadIds) };
    },
    snapshot: () => snapshot(),
    refresh: async () => {
      void refresh("manual");
      return snapshot();
    },
    autoRefresh: async () => {
      void refresh("page");
      return snapshot();
    },
    refreshHost: async ({ alias }) => {
      void refreshOne(alias).then((problem) => problem && bb.log.info(problem));
      return snapshot();
    },
  });

  function formatText(snap: Snapshot): string {
    const bg = snap.background;
    const head = [
      snap.lastRefreshAt ? `Last refresh: ${snap.lastRefreshAt}` : "Never refreshed: run `bb gpu-monitor refresh`.",
      bg.minutes === 0
        ? "Background refresh: off"
        : `Background refresh: every ${bg.minutes} min${bg.waiting ? `, waiting (${bg.waiting})` : bg.nextRunAt ? `, next at ${clock(Date.parse(bg.nextRunAt))}` : ""}`,
      snap.notice,
    ]
      .filter(Boolean)
      .join("\n");
    if (snap.hosts.length === 0)
      return `${head}\n${snap.lastRefreshAt ? "No hosts tagged with `# gpu-monitor` in the SSH config." : ""}`.trim();
    const fmtGpus = (gpus: Gpu[]) => {
      const byNode = new Map<string, Gpu[]>();
      for (const gpu of gpus) byNode.set(gpu.node, [...(byNode.get(gpu.node) ?? []), gpu]);
      return [...byNode].map(
        ([node, list]) =>
          `    ${node}: ${list.map((g) => `${g.utilization ?? "?"}%`).join(" ")} (mem ${Math.round(
            list.reduce((s, g) => s + (g.memoryUsedMiB ?? 0), 0) / 1024,
          )}/${Math.round(list.reduce((s, g) => s + (g.memoryTotalMiB ?? 0), 0) / 1024)} GiB)`,
      );
    };
    const lines: string[] = [head];
    for (const host of snap.hosts) {
      const state =
        host.checkedAt === null && !host.stale ? "pending" : host.stale ? "PAUSED" : host.reachable ? "up" : "DOWN";
      lines.push(`${host.alias} [${host.kind}] ${state}${host.error ? ` — ${host.error}` : ""}`);
      if (host.backgroundOff) lines.push(`  background off: ${host.backgroundOff}`);
      // A filesystem the login node lacks too is not offered on that cluster.
      const login = host.mounts.find((node) => node.role === "login");
      const offered = new Set(login?.mounts.filter((m) => m.state !== "absent").map((m) => m.path) ?? []);
      const broken = host.mounts
        .map((node) => ({
          node: node.node,
          bad: node.mounts
            .filter((m) => m.state === "hang" || m.state === "error" || (m.state === "absent" && offered.has(m.path)))
            .map((m) => `${m.path.split("/").pop()}${m.state === "absent" ? "" : ` (${m.state})`}`),
        }))
        .filter((entry) => entry.bad.length > 0);
      const unchecked = host.mounts.filter((node) => node.mounts.some((m) => m.state === "unchecked")).map((node) => node.node);
      const checked = host.mounts.length - unchecked.length;
      if (broken.length > 0) {
        lines.push(`  workspaces: MISSING ${broken.map((entry) => `${entry.node}: ${entry.bad.join(", ")}`).join("; ")}`);
      } else if (checked > 0) {
        lines.push(`  workspaces: ok on ${checked} node(s) (${[...offered].map((p) => p.split("/").pop()).join(", ")})`);
      }
      if (unchecked.length > 0) {
        lines.push(`  workspaces: not checked on ${unchecked.join(", ")} (no writable /dev/shm or /tmp there)`);
      }
      for (const job of host.jobs) {
        if (job.state !== "PENDING") {
          lines.push(
            `  job ${job.id} ${job.name} ${job.state} on ${job.nodeCount} node(s) ${job.nodeList}; ends ${utcText(job.end)} (left ${job.timeLeft})`,
          );
        } else {
          lines.push(
            `  job ${job.id} ${job.name} ${job.state} (${job.reason}); starts ${utcText(job.start, "unknown")}; ${job.nodeCount} node(s) for ${job.timeLimit}`,
          );
        }
        if (job.script || job.workDir) {
          lines.push(`    script: ${job.script ?? "(interactive)"}${job.workDir ? `  (submitted from ${job.workDir})` : ""}`);
        }
        if (job.error) lines.push(`    error: ${job.error}`);
        lines.push(...fmtGpus(job.gpus));
        for (const proc of job.processes) {
          const indent = "  ".repeat(proc.depth);
          const extra = [
            proc.count > 1 ? `${proc.count}x` : "",
            proc.gpuMiB > 0 ? `gpu ${(proc.gpuMiB / 1024).toFixed(1)} GiB` : "",
          ]
            .filter(Boolean)
            .join(", ");
          lines.push(
            `    ${proc.node} [${proc.step}] ${indent}${proc.command.slice(0, 160)}${extra ? `  (${extra})` : ""}`,
          );
          if (proc.cwd) lines.push(`    ${" ".repeat(proc.node.length + proc.step.length + 3)} ${indent}  in ${proc.cwd}`);
        }
      }
      lines.push(...fmtGpus(host.gpus));
    }
    return lines.join("\n");
  }

  /** Node board commands; error messages repeat their usage lines. */
  const boardCommands = [
    {
      name: "nodes",
      summary: "Print the node board: health, who uses each node, reservations, holder end (no SSH)",
      usage: "bb gpu-monitor nodes [--free] [--kind a100|h100] [--json]",
    },
    {
      name: "reserve",
      summary: "Reserve a node for a thread before launching on it; fails when another thread holds it",
      usage: 'bb gpu-monitor reserve <node> [--thread <thr_id>] [--note "..."] [--hours N]',
    },
    {
      name: "release",
      summary: "Release a node reservation when the work on it is done",
      usage: "bb gpu-monitor release <node> [--force]",
    },
    { name: "reservations", summary: "List node reservations", usage: "bb gpu-monitor reservations [--json]" },
    {
      name: "wait",
      summary: "Queue for a free node; the thread gets one message when a node is reserved for it",
      usage:
        'bb gpu-monitor wait --gpus N [--kind a100|h100] [--hosts alias,alias] [--min-hours N] [--note "what to start"] [--thread <thr_id>]',
    },
    { name: "queue", summary: "List threads waiting for a node", usage: "bb gpu-monitor queue [--json]" },
    { name: "unwait", summary: "Leave the wait queue", usage: "bb gpu-monitor unwait <id> [--force]" },
  ];
  bb.cli.register({
    name: "gpu-monitor",
    summary: "GPU host status, the node board, node reservations and the wait queue",
    commands: [
      { name: "status", summary: "Print the latest snapshot", usage: "bb gpu-monitor status [--json]" },
      {
        name: "refresh",
        summary: "Poll every host now (or only the given aliases), then print",
        usage: "bb gpu-monitor refresh [<alias>...] [--json]",
      },
      { name: "hosts", summary: "List hosts tagged in the SSH config", usage: "bb gpu-monitor hosts" },
      {
        name: "notify-test",
        summary: "Send one Telegram message in the job-start format, marked TEST",
        usage: "bb gpu-monitor notify-test",
      },
      {
        name: "background-run",
        summary: "Run one background cycle now (same checks and breakers as the timer)",
        usage: "bb gpu-monitor background-run [--json]",
      },
      {
        name: "resume",
        summary: "Lift paused servers (penalty or backoff) before their retry time",
        usage: "bb gpu-monitor resume [<HostName>|<alias>...]",
      },
      ...boardCommands,
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const [command] = argv.filter((arg) => arg !== "--json");
      const print = (snap: Snapshot) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(snap) : formatText(snap),
      });
      const fail = (message: string) => ({ exitCode: 1, stderr: message });
      const usage = (name: string) => boardCommands.find((entry) => entry.name === name)?.usage ?? "";
      const rest = command === undefined ? [] : argv.slice(argv.indexOf(command) + 1);
      switch (command) {
        case "nodes": {
          const args = parseArgs(rest, { free: "flag", kind: "value", json: "flag" });
          if (typeof args === "string" || args.positionals.length > 0) {
            return fail(`${typeof args === "string" ? args : "unexpected argument"}\nUsage: ${usage("nodes")}`);
          }
          const now = Date.now();
          const all = board(now);
          const kind = args.values.kind ?? null;
          const nodes = all.filter((node) => kindMatches(node, kind) && (!args.flags.has("free") || node.free));
          if (json) return { exitCode: 0, stdout: JSON.stringify({ nodes, lastRefreshAt }) };
          if (all.length === 0) {
            return {
              exitCode: 0,
              stdout: "No nodes on the board: the last snapshot has no running job (see `bb gpu-monitor status`).",
            };
          }
          const head = `${nodes.length} node(s)${args.flags.has("free") ? "" : `, ${nodes.filter((node) => node.free).length} free`}${kind ? ` of kind ${kind}` : ""}. Last refresh: ${lastRefreshAt ?? "never"}.`;
          if (nodes.length === 0) {
            return {
              exitCode: 0,
              stdout: `No ${args.flags.has("free") ? "free " : ""}node${kind ? ` of kind ${kind}` : ""}. To get one when it frees up: \`${usage("wait")}\`, then end your turn.`,
            };
          }
          const titles = await threadTitles(nodes.map((node) => node.reservation?.threadId));
          const stale = nodes.every((node) => node.stale)
            ? "\nAll of this is stale (hosts unreachable or not polled lately): no node is free until a poll succeeds; see `bb gpu-monitor status`."
            : "";
          return { exitCode: 0, stdout: `${head}\n${formatBoard(nodes, titles, now)}${stale}` };
        }
        case "reserve": {
          const args = parseArgs(rest, { thread: "value", note: "value", hours: "value", json: "flag" });
          if (typeof args === "string" || args.positionals.length !== 1) {
            return fail(`${typeof args === "string" ? args : "name one node"}\nUsage: ${usage("reserve")}`);
          }
          const hours = numberOption(args, "hours", { fallback: 12, min: 0.1, max: 336 });
          if (typeof hours === "string") return fail(hours);
          const threadId = args.values.thread ?? ctx.threadId ?? null;
          if (threadId !== null && !/^thr_\w+$/.test(threadId)) return fail(`--thread must be a thread id like thr_abc123, not "${threadId}"`);
          if (args.values.thread && !(await findThread(args.values.thread))) {
            return fail(`Thread ${args.values.thread} not found.`);
          }
          const node = args.positionals[0]!;
          if (!/^[\w.-]{1,64}$/.test(node)) return fail(`"${node}" is not a node name (see \`bb gpu-monitor nodes\`)`);
          const now = Date.now();
          const nodes = board(now);
          const result = reserve(
            reservations,
            { node, threadId, note: (args.values.note ?? "").slice(0, 500), hours: hours ?? 12, source: "cli", now },
            statesOf(nodes, now),
          );
          if (!result.ok) {
            const holder = result.holder;
            const titles = await threadTitles([holder.threadId]);
            return fail(
              `${node} is reserved by ${describeHolderThread(holder, titles)} since ${stamp(holder.since)}, until ${stamp(holder.expiresAt)}${holder.note ? ` (${holder.note})` : ""}. Not reserved for you. Take another node (\`bb gpu-monitor nodes --free\`) or queue for one (\`bb gpu-monitor wait\`).`,
            );
          }
          reservations = result.list;
          await saveReservations();
          const seen = nodes.filter((entry) => entry.node === node);
          const warnings = [
            seen.length === 0 ? `${node} is not on the node board (no running job of a monitored account holds it)` : null,
            ...seen.map((entry) =>
              entry.health === "degraded"
                ? `${node} is DEGRADED (${entry.healthReason})`
                : entry.busy === "foreign"
                  ? `${node} is in use (${entry.occupant})`
                  : entry.busy === "ours" && !result.renewed
                    ? `${node} already runs processes of the holder account (${entry.occupant}); keep the reservation only if they are yours`
                    : entry.stale
                    ? `the data for ${node} is stale; refresh before you rely on it (\`bb gpu-monitor refresh ${entry.alias}\`)`
                    : null,
            ),
          ].filter(Boolean);
          if (json) return { exitCode: 0, stdout: JSON.stringify({ reservation: result.reservation, warnings }) };
          return {
            exitCode: 0,
            stdout: [
              `${result.renewed ? "Renewed: " : "Reserved "}${node} for ${threadId ?? "you (no thread)"} until ${stamp(result.reservation.expiresAt)}. Release it when you are done: \`bb gpu-monitor release ${node}\`.`,
              ...warnings.map((warning) => `Warning: ${warning}.`),
            ].join("\n"),
          };
        }
        case "release": {
          const args = parseArgs(rest, { thread: "value", force: "flag", json: "flag" });
          if (typeof args === "string" || args.positionals.length !== 1) {
            return fail(`${typeof args === "string" ? args : "name one node"}\nUsage: ${usage("release")}`);
          }
          const node = args.positionals[0]!;
          const result = release(reservations, node, {
            threadId: args.values.thread ?? ctx.threadId ?? null,
            force: args.flags.has("force"),
          });
          if (!result.ok) {
            if (result.holder === null) return { exitCode: 0, stdout: `${node} is not reserved.` };
            const titles = await threadTitles([result.holder.threadId]);
            return fail(
              `${node} is reserved by ${describeHolderThread(result.holder, titles)} since ${stamp(result.holder.since)}; not released. Add --force only when that thread no longer uses the node.`,
            );
          }
          reservations = result.list;
          await saveReservations();
          return { exitCode: 0, stdout: json ? JSON.stringify({ released: result.released }) : `Released ${node}.` };
        }
        case "reservations": {
          const titles = await threadTitles(reservations.map((entry) => entry.threadId));
          if (json) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                reservations: reservations.map((entry) => ({ ...entry, threadTitle: titles[entry.threadId ?? ""] ?? null })),
              }),
            };
          }
          const now = Date.now();
          return {
            exitCode: 0,
            stdout:
              reservations
                .map(
                  (entry) =>
                    `${entry.node}  ${describeHolderThread(entry, titles)}  since ${stamp(entry.since)}  until ${stamp(entry.expiresAt)}${
                      Date.parse(entry.expiresAt) <= now
                        ? " (past its time; kept while its processes run or the node cannot be read)"
                        : ""
                    }${entry.source === "queue" ? "  from the wait queue" : ""}${entry.note ? `  ${entry.note}` : ""}`,
                )
                .join("\n") || "No reservations.",
          };
        }
        case "wait": {
          const args = parseArgs(rest, {
            gpus: "value",
            kind: "value",
            hosts: "value",
            "min-hours": "value",
            note: "value",
            thread: "value",
            json: "flag",
          });
          if (typeof args === "string" || args.positionals.length > 0) {
            return fail(`${typeof args === "string" ? args : "unexpected argument"}\nUsage: ${usage("wait")}`);
          }
          const gpus = numberOption(args, "gpus", { fallback: null, min: 1, max: 64, integer: true });
          if (typeof gpus === "string") return fail(gpus);
          if (gpus === null) return fail(`--gpus is required\nUsage: ${usage("wait")}`);
          const minHours = numberOption(args, "min-hours", { fallback: null, min: 0, max: 336 });
          if (typeof minHours === "string") return fail(minHours);
          const hosts = args.values.hosts === undefined ? null : args.values.hosts.split(",").map((alias) => alias.trim()).filter(Boolean);
          const unknown = hosts?.filter((alias) => !order.includes(alias)) ?? [];
          if (hosts?.length === 0 || unknown.length > 0) {
            return fail(`--hosts takes monitored SSH aliases (${order.join(", ") || "none yet"})${unknown.length > 0 ? `; unknown: ${unknown.join(", ")}` : ""}`);
          }
          const threadId = args.values.thread ?? ctx.threadId;
          if (!threadId) return fail("No thread to message: run this inside a bb thread or pass --thread <thr_id>.");
          if (args.values.thread && !(await findThread(threadId))) return fail(`Thread ${threadId} not found.`);
          const kind = args.values.kind?.trim() || null;
          const note = (args.values.note ?? "").slice(0, 500);
          const same = (entry: WaitEntry) =>
            entry.threadId === threadId &&
            entry.gpus === gpus &&
            entry.kind === kind &&
            entry.minHours === minHours &&
            JSON.stringify(entry.hosts) === JSON.stringify(hosts);
          let entry = waitQueue.entries.find(same);
          const repeated = entry !== undefined;
          if (entry) {
            if (note) entry.note = note;
          } else {
            waitQueue.seq += 1;
            entry = {
              id: `w${waitQueue.seq}`,
              threadId,
              gpus,
              kind,
              hosts,
              minHours,
              note,
              createdAt: new Date().toISOString(),
              failures: 0,
              retryAt: null,
              offered: null,
            };
            waitQueue.entries.push(entry);
          }
          await saveQueue();
          const position = waitQueue.entries.indexOf(entry) + 1;
          if (json) return { exitCode: 0, stdout: JSON.stringify({ entry, position, repeated }) };
          return {
            exitCode: 0,
            stdout: `${repeated ? "Already waiting" : "Waiting"} as ${entry.id} (position ${position} of ${waitQueue.entries.length}) for ${describeWait(entry)}. Thread ${threadId} gets one message when a node is reserved for it. End your turn now and do not poll. Cancel: \`bb gpu-monitor unwait ${entry.id}\`.`,
          };
        }
        case "queue": {
          if (json) return { exitCode: 0, stdout: JSON.stringify({ queue: waitQueue.entries }) };
          const titles = await threadTitles(waitQueue.entries.map((entry) => entry.threadId));
          return {
            exitCode: 0,
            stdout:
              waitQueue.entries
                .map(
                  (entry) =>
                    `${entry.id}  thread ${entry.threadId}${titles[entry.threadId] ? ` "${titles[entry.threadId]}"` : ""}  ${describeWait(entry)}  since ${stamp(entry.createdAt)}${entry.note ? `  ${entry.note}` : ""}`,
                )
                .join("\n") || "Nobody is waiting.",
          };
        }
        case "unwait": {
          const args = parseArgs(rest, { thread: "value", force: "flag", json: "flag" });
          if (typeof args === "string" || args.positionals.length !== 1) {
            return fail(`${typeof args === "string" ? args : "name one queue entry"}\nUsage: ${usage("unwait")}`);
          }
          const id = args.positionals[0]!;
          const entry = waitQueue.entries.find((waiting) => waiting.id === id);
          if (!entry) return fail(`No queue entry ${id} (see \`bb gpu-monitor queue\`).`);
          const caller = args.values.thread ?? ctx.threadId ?? null;
          if (!args.flags.has("force") && caller !== null && caller !== entry.threadId) {
            return fail(`${id} belongs to thread ${entry.threadId}; not removed. Add --force to remove it anyway.`);
          }
          waitQueue.entries = waitQueue.entries.filter((waiting) => waiting.id !== id);
          await saveQueue();
          return { exitCode: 0, stdout: json ? JSON.stringify({ removed: entry }) : `Removed ${id} from the queue.` };
        }
        case undefined:
        case "status":
          return print(snapshot());
        case "refresh": {
          const aliases = argv.slice(1).filter((arg) => arg !== "--json");
          if (aliases.length === 0) {
            await refresh();
            return print(snapshot());
          }
          const problems = (await Promise.all(aliases.map((alias) => refreshOne(alias)))).filter(Boolean);
          const snap = snapshot();
          const only = { ...snap, hosts: snap.hosts.filter((host) => aliases.includes(host.alias)) };
          return problems.length > 0
            ? {
                exitCode: 1,
                stderr: problems.join("\n"),
                stdout: only.hosts.length === 0 ? "" : json ? JSON.stringify(only) : formatText(only),
              }
            : print(only);
        }
        case "notify-test": {
          const host = [...statuses.values()].find((status) => status.jobs.length > 0);
          const job = host?.jobs[0];
          const sample = job && host ? formatStarts(host.alias, [job]) : "🚀 Job started on <alias>\n\n(no jobs known yet)";
          await sendTelegram(`TEST (gpu-monitor notify-test, nothing started)\n\n${sample}`);
          return { exitCode: 0, stdout: "Sent one test message; see the plugin log for the result." };
        }
        case "background-run": {
          const waiting = backgroundWaiting();
          if (waiting) return { exitCode: 1, stderr: `Background refresh would not run now: ${waiting}.` };
          if (refreshing) await refreshing;
          await backgroundRun();
          return print(snapshot());
        }
        case "resume": {
          const names = argv.slice(1).filter((arg) => arg !== "--json");
          const lifted = [...gates.keys()].filter(
            (key) =>
              names.length === 0 ||
              names.some((name) => key === name || key === `alias:${name}` || key.startsWith(`node:${name}:`)),
          );
          for (const key of lifted) gates.delete(key);
          for (const key of lifted) failures.delete(key);
          await saveGates();
          const rearmed = [...breakers.keys()].filter((key) => names.length === 0 || names.includes(key));
          resetBreakers(rearmed);
          if (lifted.length === 0 && rearmed.length > 0) {
            return { exitCode: 0, stdout: `Background polling re-armed: ${rearmed.join(", ")}` };
          }
          return { exitCode: 0, stdout: lifted.length > 0 ? `Resumed: ${lifted.join(", ")}` : "Nothing paused." };
        }
        case "hosts":
          return { exitCode: 0, stdout: order.join("\n") || "(none)" };
      }
      return {
        exitCode: 1,
        stderr:
          "Usage: bb gpu-monitor [status|refresh|background-run|hosts|resume|nodes|reserve|release|reservations|wait|queue|unwait] [--json]",
      };
    },
  });
}
