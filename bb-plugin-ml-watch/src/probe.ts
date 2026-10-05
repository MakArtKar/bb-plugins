// Input and output of probe.sh.
import type { Gpu, SlurmObservation } from "./model";

export type ProbeRun = { id: string; jobId: string | null; pid: number | null; logPath: string | null };

export type ProbeResult = {
  slurm?: SlurmObservation;
  pidAlive?: boolean;
  logAgeSec?: number;
  logSize?: number;
  exitMarker?: number;
  exitOffset?: number;
  wandbUrl?: string;
  logError?: string;
  errorOffset?: number;
  logTail?: string;
  gpus: Gpu[];
  error?: string;
};

const field = (value: string | null | number) => String(value ?? "-").replace(/[\t\n\r]/g, " ") || "-";

/** probe.sh with its run list prepended as a quoted heredoc. */
export function probeScript(probe: string, runs: ProbeRun[]): string {
  const lines = runs.map((r) => [r.id, r.jobId, r.pid, r.logPath].map(field).join("\t"));
  return `MLW_RUNS=$(cat <<'MLW_EOF'\n${lines.join("\n")}\nMLW_EOF\n)\n${probe}`;
}

const num = (value: string | undefined) => {
  const parsed = Number(value);
  return value === undefined || value === "" || value === "-" || !Number.isFinite(parsed) ? null : parsed;
};
const dash = (value: string | undefined) => (value === undefined || value === "" || value === "-" ? null : value);

export function parseGpuLine(f: string[], offset: number): Gpu {
  return {
    node: f[offset] ?? "",
    index: num(f[offset + 1]) ?? 0,
    name: f[offset + 2] ?? "",
    utilization: num(f[offset + 3]),
    memoryUsedMiB: num(f[offset + 4]),
    memoryTotalMiB: num(f[offset + 5]),
  };
}

export function parseProbe(stdout: string): Map<string, ProbeResult> {
  const results = new Map<string, ProbeResult>();
  const get = (id: string) => {
    let result = results.get(id);
    if (!result) results.set(id, (result = { gpus: [] }));
    return result;
  };
  for (const line of stdout.split("\n")) {
    const f = line.split("\t");
    const id = f[1];
    if (!id) continue;
    switch (f[0]) {
      case "SLURM":
        get(id).slurm = {
          state: f[2] ?? "",
          exitCode: dash(f[3]),
          reason: dash(f[4]),
          nodes: (f[5] ?? "").split(" ").filter(Boolean),
          elapsed: dash(f[6]),
          timeLimit: dash(f[7]),
        };
        break;
      case "PID":
        get(id).pidAlive = f[2] === "alive";
        break;
      case "LOG":
        get(id).logAgeSec = num(f[2]) ?? undefined;
        break;
      case "SIZE":
        get(id).logSize = num(f[2]) ?? undefined;
        break;
      case "EXIT":
        get(id).exitMarker = num(f[2]) ?? undefined;
        get(id).exitOffset = num(f[3]) ?? undefined;
        break;
      case "WANDB":
        get(id).wandbUrl = f[2];
        break;
      case "ERROR":
        get(id).errorOffset = num(f[2]) ?? undefined;
        get(id).logError = f.slice(3).join(" ");
        break;
      case "TAIL":
        get(id).logTail = f.slice(2).join(" ");
        break;
      case "GPU":
        get(id).gpus.push(parseGpuLine(f, 2));
        break;
      case "ERR":
        get(id).error = f.slice(2).join(" ");
        break;
    }
  }
  return results;
}

export const NODE_GPU_QUERY =
  "nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits";

/** Command for one compute node: its GPUs, and which of `pids` live there. */
export function nodeCommand(pids: number[]): string {
  const checks = pids.map((pid) => `kill -0 ${pid} 2>/dev/null && echo "ALIVE\t${pid}"`).join("; ");
  return `${NODE_GPU_QUERY} | sed 's/^/GPUCSV\t/'${checks ? `; ${checks}` : ""}; true`;
}

export function parseNode(node: string, stdout: string): { gpus: Gpu[]; alive: Set<number> } {
  const gpus: Gpu[] = [];
  const alive = new Set<number>();
  for (const line of stdout.split("\n")) {
    if (line.startsWith("ALIVE\t")) alive.add(Number(line.slice(6)));
    if (!line.startsWith("GPUCSV\t")) continue;
    const f = line.slice(7).split(",").map((part) => part.trim());
    if (f.length < 5 || !/^\d+$/.test(f[0]!)) continue;
    gpus.push({ node, index: Number(f[0]), name: f[1] ?? "", utilization: num(f[2]), memoryUsedMiB: num(f[3]), memoryTotalMiB: num(f[4]) });
  }
  return { gpus, alive };
}
