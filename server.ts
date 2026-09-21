// bb-plugin-gpu-monitor — polls GPU hosts over SSH and serves snapshots.
//
// Hosts come from ~/.ssh/config: every `Host` block that contains a
// `# gpu-monitor` comment is monitored. collect.sh runs on the remote side
// (`ssh <alias> bash -s`) and prints tab-separated records; this file only
// parses them. No agent is involved, so polling costs no tokens.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const gpuSchema = z.object({
  node: z.string(),
  index: z.number(),
  name: z.string(),
  utilization: z.number().nullable(),
  memoryUsedMiB: z.number().nullable(),
  memoryTotalMiB: z.number().nullable(),
});
export type Gpu = z.infer<typeof gpuSchema>;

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
  /** Slurm ISO time without zone (cluster-local), or null when unknown. */
  start: z.string().nullable(),
  end: z.string().nullable(),
  reason: z.string(),
  gres: z.string(),
  gpus: z.array(gpuSchema),
  error: z.string().nullable(),
});
export type Job = z.infer<typeof jobSchema>;

const hostSchema = z.object({
  alias: z.string(),
  kind: z.enum(["cluster", "machine", "unknown"]),
  reachable: z.boolean(),
  error: z.string().nullable(),
  checkedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
  jobs: z.array(jobSchema),
  gpus: z.array(gpuSchema),
});
export type HostStatus = z.infer<typeof hostSchema>;

const snapshotSchema = z.object({
  hosts: z.array(hostSchema),
  refreshing: z.boolean(),
  intervalSeconds: z.number(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const rpcContract = defineRpcContract({
  snapshot: { input: z.null(), output: snapshotSchema },
  refresh: { input: z.null(), output: snapshotSchema },
});

const CHANGED = "gpu-monitor-changed";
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

// One multiplexed connection per login alias, shared by the collector and
// by every compute-node hop. ControlPath must stay short (macOS: 104 bytes).
const MUX = ["-o", "ControlMaster=auto", "-o", "ControlPath=/tmp/bb-gpumon-%C", "-o", "ControlPersist=300"];
const BASE = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10", "-T"];
const NODE_QUERY =
  "nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits";

function runSsh(args: string[], stdin: string, timeoutMs: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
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
    child.stdin.end(stdin);
  });
}

const lastLines = (text: string) => text.trim().split("\n").filter(Boolean).slice(-2).join(" ");

/**
 * SSH options that reach a compute node through the login alias. The user
 * and keys come from the alias' own config (`ssh -G`). pam_slurm_adopt puts
 * the session into the job's extern step, which sees all of the job's GPUs.
 */
async function nodeHopArgs(alias: string, knownHosts: string): Promise<string[] | string> {
  const resolved = await runSsh(["-G", alias], "", 10_000);
  if (resolved.code !== 0) return lastLines(resolved.stderr) || "ssh -G failed";
  const args = [...BASE, "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new"];
  args.push("-o", `UserKnownHostsFile=${knownHosts}`);
  for (const line of resolved.stdout.split("\n")) {
    const [key, ...rest] = line.trim().split(" ");
    const value = rest.join(" ");
    if (key === "user") args.push("-l", value);
    if (key === "identityfile") args.push("-i", value.replace(/^~/, homedir()));
  }
  // %%C reaches the inner ssh as %C, so the hop reuses the alias' master.
  const proxy = ["ssh", ...MUX, ...BASE, "-W", "%h:%p", alias]
    .map((part) => part.replace(/%C/g, "%%C"))
    .join(" ");
  args.push("-o", `ProxyCommand=${proxy}`);
  return args;
}

const num = (value: string | undefined) => {
  const parsed = Number(value);
  return value === undefined || value === "" || !Number.isFinite(parsed) ? null : parsed;
};
const time = (value: string | undefined) =>
  value === undefined || value === "" || value === "N/A" || value === "Unknown" ? null : value;

type Parsed = Omit<HostStatus, "checkedAt" | "durationMs"> & { nodesByJob: Record<string, string[]> };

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
          gpus: [],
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
    intervalSeconds: {
      type: "number",
      label: "Refresh interval (seconds)",
      description: "How often every tagged SSH host is polled. Minimum 30.",
      default: 120,
    },
    sshConfigPath: {
      type: "string",
      label: "SSH config path",
      description: "Hosts with a `# gpu-monitor` comment in their Host block are monitored.",
      default: "~/.ssh/config",
    },
  });

  // Path installs run server.ts from the package root; built bundles run from dist/.
  const script = await readFile(join(pluginDir, "collect.sh"), "utf8").catch(() =>
    readFile(join(pluginDir, "..", "collect.sh"), "utf8"),
  );
  const statuses = new Map<string, HostStatus>();
  let order: string[] = [];
  let refreshing: Promise<void> | null = null;
  let intervalSeconds = 120;

  const snapshot = (): Snapshot => ({
    hosts: order.map(
      (alias) =>
        statuses.get(alias) ?? {
          alias,
          kind: "unknown",
          reachable: false,
          error: null,
          checkedAt: null,
          durationMs: null,
          jobs: [],
          gpus: [],
        },
    ),
    refreshing: refreshing !== null,
    intervalSeconds,
  });

  async function pollHost(alias: string) {
    const started = Date.now();
    const result = await runSsh([...MUX, ...BASE, alias, "bash -s"], script, 90_000);
    const { nodesByJob, ...parsed } = parseOutput(alias, result.stdout);
    const noOutput = !result.stdout.includes("MODE\t");
    if (result.code !== 0 || noOutput) {
      parsed.reachable = !noOutput;
      parsed.error = lastLines(result.stderr) || `ssh exited with ${result.code}`;
    }
    await readNodeGpus(alias, parsed.jobs, nodesByJob);
    const previous = statuses.get(alias);
    statuses.set(alias, {
      ...parsed,
      kind: parsed.kind === "unknown" ? (previous?.kind ?? "unknown") : parsed.kind,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    });
    bb.realtime.publish(CHANGED, { alias });
  }

  /** nvidia-smi on every node of every running job, in parallel. */
  async function readNodeGpus(alias: string, jobs: Job[], nodesByJob: Record<string, string[]>) {
    const targets = jobs.filter((job) => (nodesByJob[job.id]?.length ?? 0) > 0);
    if (targets.length === 0) return;
    const hop = await nodeHopArgs(alias, "/tmp/bb-gpumon-known_hosts");
    await Promise.all(
      targets.map(async (job) => {
        if (typeof hop === "string") {
          job.error = `cannot reach nodes: ${hop}`;
          return;
        }
        const errors: string[] = [];
        const perNode = await Promise.all(
          nodesByJob[job.id]!.map(async (node) => {
            const out = await runSsh([...hop, node, NODE_QUERY], "", 45_000);
            const gpus = parseGpuCsv(node, out.stdout);
            if (gpus.length === 0) errors.push(`${node}: ${lastLines(out.stderr) || "no GPUs reported"}`);
            return gpus;
          }),
        );
        job.gpus = perNode.flat();
        if (errors.length > 0) job.error = errors.join("; ");
      }),
    );
  }

  function refresh(): Promise<void> {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const current = await settings.get();
      intervalSeconds = Math.max(30, current.intervalSeconds);
      const raw = current.sshConfigPath.trim() || "~/.ssh/config";
      const path = raw.startsWith("~") ? join(homedir(), raw.slice(1)) : raw;
      order = await discoverHosts(path);
      for (const alias of statuses.keys()) if (!order.includes(alias)) statuses.delete(alias);
      bb.realtime.publish(CHANGED, {});
      await Promise.all(order.map((alias) => pollHost(alias)));
    })().finally(() => {
      refreshing = null;
      bb.realtime.publish(CHANGED, {});
    });
    return refreshing;
  }

  bb.rpc.register(rpcContract, {
    snapshot: () => snapshot(),
    refresh: async () => {
      void refresh();
      return snapshot();
    },
  });

  bb.background.service("poller", {
    async start(signal) {
      while (!signal.aborted) {
        // Do not hold shutdown for an in-flight poll; its ssh calls time out on their own.
        const aborted = new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        await Promise.race([
          refresh().catch((error) => bb.log.error(`refresh failed: ${String(error)}`)),
          aborted,
        ]);
        if (signal.aborted) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, intervalSeconds * 1000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      }
    },
  });

  function formatText(snap: Snapshot): string {
    if (snap.hosts.length === 0) return "No hosts tagged with `# gpu-monitor` in the SSH config.";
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
    const lines: string[] = [];
    for (const host of snap.hosts) {
      const state = host.checkedAt === null ? "pending" : host.reachable ? "up" : "DOWN";
      lines.push(`${host.alias} [${host.kind}] ${state}${host.error ? ` — ${host.error}` : ""}`);
      for (const job of host.jobs) {
        if (job.state === "RUNNING") {
          lines.push(
            `  job ${job.id} ${job.name} RUNNING on ${job.nodeCount} node(s) ${job.nodeList}; ends ${job.end ?? "?"} (left ${job.timeLeft})`,
          );
        } else {
          lines.push(
            `  job ${job.id} ${job.name} ${job.state} (${job.reason}); starts ${job.start ?? "unknown"}; ${job.nodeCount} node(s) for ${job.timeLimit}`,
          );
        }
        if (job.error) lines.push(`    error: ${job.error}`);
        lines.push(...fmtGpus(job.gpus));
      }
      lines.push(...fmtGpus(host.gpus));
    }
    return lines.join("\n");
  }

  bb.cli.register({
    name: "gpu-monitor",
    summary: "Show GPU host status collected over SSH",
    commands: [
      { name: "status", summary: "Print the latest snapshot", usage: "bb gpu-monitor status [--json]" },
      { name: "refresh", summary: "Poll every host now, then print", usage: "bb gpu-monitor refresh [--json]" },
      { name: "hosts", summary: "List hosts tagged in the SSH config", usage: "bb gpu-monitor hosts" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const [command] = argv.filter((arg) => arg !== "--json");
      const print = (snap: Snapshot) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(snap) : formatText(snap),
      });
      switch (command) {
        case undefined:
        case "status":
          return print(snapshot());
        case "refresh":
          await refresh();
          return print(snapshot());
        case "hosts":
          return { exitCode: 0, stdout: order.join("\n") || "(none)" };
      }
      return {
        exitCode: 1,
        stderr: "Usage: bb gpu-monitor [status|refresh|hosts] [--json]",
      };
    },
  });
}
