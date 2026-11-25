// bb-plugin-gpu-monitor — the GPU page in the left sidebar.
//
// All data comes from server.ts over RPC; the server's "gpu-monitor-changed"
// signal triggers a refetch after every host poll. Two views: the host cards,
// and the node board with reservations and the wait queue ("Nodes").
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { BoardView, Gpu, HostStatus, Job, Mount, NodeMounts, Proc, rpcContract, Snapshot } from "./server";
import type { BoardNode } from "./src/board";
import type { WaitEntry } from "./src/queue";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

function useSnapshot() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    (method: "snapshot" | "refresh" | "autoRefresh") => {
      rpc.call(method).then(
        (result) => {
          setSnapshot(result);
          setError(null);
        },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      );
    },
    [rpc],
  );
  useEffect(() => load("snapshot"), [load]);
  useRealtime("gpu-monitor-changed", () => load("snapshot"));
  const refreshHost = useCallback(
    (alias: string) => {
      rpc.call("refreshHost", { alias }).then(
        (result) => {
          setSnapshot(result);
          setError(null);
        },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      );
    },
    [rpc],
  );
  return {
    snapshot,
    error,
    refresh: () => load("refresh"),
    autoRefresh: () => load("autoRefresh"),
    refreshHost,
  };
}

// The server stores Slurm times as UTC with a `Z` (squeue runs with TZ=UTC),
// so they show in the viewer's zone wherever the viewer is. A snapshot saved
// before that change has zoneless times; they parse as local time.
function parseSlurmTime(value: string | null): Date | null {
  if (value === null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function relative(date: Date | null, now: number): string {
  if (date === null) return "unknown";
  let seconds = Math.round((date.getTime() - now) / 1000);
  const past = seconds < 0;
  seconds = Math.abs(seconds);
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const text = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  return past ? `${text} ago` : `in ${text}`;
}

function absolute(date: Date | null): string {
  if (date === null) return "—";
  return date.toLocaleString(undefined, {
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function utilClass(util: number | null): string {
  if (util === null) return "bg-muted";
  if (util >= 70) return "bg-emerald-500";
  if (util >= 30) return "bg-amber-500";
  if (util > 0) return "bg-orange-500";
  return "bg-red-500/70";
}

function GpuBar({ gpu }: { gpu: Gpu }) {
  const util = gpu.utilization ?? 0;
  const mem =
    gpu.memoryUsedMiB !== null && gpu.memoryTotalMiB
      ? `${(gpu.memoryUsedMiB / 1024).toFixed(1)}/${Math.round(gpu.memoryTotalMiB / 1024)} GiB`
      : "";
  return (
    <div
      className="flex items-center gap-2 text-xs"
      title={`${gpu.node} GPU ${gpu.index} · ${gpu.name} · ${gpu.utilization ?? "?"}% · ${mem}`}
    >
      <span className="w-4 shrink-0 text-right font-mono text-muted-foreground">{gpu.index}</span>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full", utilClass(gpu.utilization))} style={{ width: `${Math.max(util, 2)}%` }} />
      </div>
      <span className="w-9 shrink-0 text-right font-mono tabular-nums">{gpu.utilization ?? "?"}%</span>
      <span className="hidden w-24 shrink-0 text-right font-mono tabular-nums text-muted-foreground sm:inline">{mem}</span>
    </div>
  );
}

function GpuGrid({ gpus }: { gpus: Gpu[] }) {
  const byNode = new Map<string, Gpu[]>();
  for (const gpu of gpus) byNode.set(gpu.node, [...(byNode.get(gpu.node) ?? []), gpu]);
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {[...byNode].map(([node, list]) => {
        const avg = Math.round(list.reduce((s, g) => s + (g.utilization ?? 0), 0) / list.length);
        return (
          <div key={node} className="rounded-md border border-border p-2.5">
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <span className="font-mono font-medium">{node}</span>
              <span className="text-muted-foreground">
                {list.length}× {list[0]?.name.replace(/^NVIDIA /, "")} · avg {avg}%
              </span>
            </div>
            <div className="space-y-1">
              {list.map((gpu) => (
                <GpuBar key={gpu.index} gpu={gpu} />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="truncate text-sm">{children}</div>
    </div>
  );
}

function JobCard({ job, now }: { job: Job; now: number }) {
  // Everything but PENDING holds nodes (RUNNING, COMPLETING, CONFIGURING, ...).
  const running = job.state !== "PENDING";
  const start = parseSlurmTime(job.start);
  const end = parseSlurmTime(job.end);
  return (
    <div className="rounded-md border border-border bg-background/50 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            "rounded px-1.5 py-0.5 text-[11px] font-medium",
            job.state === "RUNNING"
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : running
                ? "bg-sky-500/15 text-sky-600 dark:text-sky-400"
                : "bg-amber-500/15 text-amber-600 dark:text-amber-400",
          )}
        >
          {job.state}
        </span>
        <span className="font-medium">{job.name}</span>
        <span className="font-mono text-xs text-muted-foreground">
          #{job.id} · {job.partition}
        </span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {running ? (
          <>
            <Stat label="Ends (ETA)">
              {relative(end, now)} <span className="text-muted-foreground">· {absolute(end)}</span>
            </Stat>
            <Stat label="Elapsed / limit">
              {job.elapsed} / {job.timeLimit}
            </Stat>
            <Stat label="Nodes">
              {job.nodeCount} <span className="font-mono text-muted-foreground">{job.nodeList}</span>
            </Stat>
            <Stat label="GPUs">{job.gres.replace(/^gres\//, "")} per node</Stat>
          </>
        ) : (
          <>
            <Stat label="Starts (ETA)">
              {relative(start, now)} <span className="text-muted-foreground">· {absolute(start)}</span>
            </Stat>
            <Stat label="Planned time">{job.timeLimit}</Stat>
            <Stat label="Nodes">{job.nodeCount}</Stat>
            <Stat label="Reason">{job.reason}</Stat>
          </>
        )}
      </div>
      {job.script || job.workDir ? (
        <div className="mt-2 space-y-0.5 text-xs">
          {job.script ? (
            <div className="flex gap-2">
              <span className="w-16 shrink-0 text-muted-foreground">Script</span>
              <span className="min-w-0 break-all font-mono">{job.script}</span>
            </div>
          ) : null}
          {job.workDir ? (
            <div className="flex gap-2">
              <span className="w-16 shrink-0 text-muted-foreground">Submitted</span>
              <span className="min-w-0 break-all font-mono">{job.workDir}</span>
            </div>
          ) : null}
        </div>
      ) : null}
      {job.error ? <p className="mt-2 text-xs text-destructive">{job.error}</p> : null}
      {job.gpus.length > 0 ? (
        <div className="mt-3">
          <GpuGrid gpus={job.gpus} />
        </div>
      ) : null}
      {job.processes.length > 0 ? <ProcessTree processes={job.processes} /> : null}
    </div>
  );
}

function formatAge(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Every command running in the job, per node and step: the batch script and
 * whatever it sleeps on, srun tasks, and sessions started over ssh or tmux
 * ("extern"). Sibling processes with the same command line show as one row.
 */
function ProcessTree({ processes }: { processes: Proc[] }) {
  const nodes = [...new Set(processes.map((proc) => proc.node))];
  return (
    <details className="mt-3 rounded-md border border-border">
      <summary className="cursor-pointer select-none px-2.5 py-1.5 text-xs font-medium">
        Processes
        <span className="ml-2 font-normal text-muted-foreground">
          {processes.filter((proc) => proc.depth === 0).length} started command(s) on {nodes.length} node(s)
        </span>
      </summary>
      <div className="space-y-2 px-2.5 pb-2.5">
        {nodes.map((node) => (
          <div key={node}>
            {nodes.length > 1 ? <div className="mb-1 font-mono text-xs font-medium">{node}</div> : null}
            <div className="space-y-1">
              {processes
                .filter((proc) => proc.node === node)
                .map((proc, index) => (
                  <div
                    key={`${proc.step}-${proc.pid}-${index}`}
                    className={cn("min-w-0 text-xs", proc.depth === 0 && index > 0 && "border-t border-border pt-1")}
                    style={{ paddingLeft: `${proc.depth * 16}px` }}
                  >
                    <div className="flex min-w-0 items-start gap-1.5">
                      {proc.depth === 0 ? (
                        <span
                          className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground"
                          title="Slurm job step: batch = sbatch script, extern = ssh/tmux sessions, number = srun step"
                        >
                          {proc.step}
                        </span>
                      ) : (
                        <span className="shrink-0 text-muted-foreground">└</span>
                      )}
                      {proc.count > 1 ? (
                        <span className="shrink-0 font-medium text-muted-foreground">{proc.count}×</span>
                      ) : null}
                      <span className="min-w-0 flex-1 break-all font-mono" title={`pid ${proc.pid}`}>
                        {proc.command}
                      </span>
                      <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                        {proc.gpuMiB > 0 ? (
                          <span className="mr-1.5 font-medium text-emerald-600 dark:text-emerald-400">
                            GPU {(proc.gpuMiB / 1024).toFixed(1)} GiB
                          </span>
                        ) : null}
                        {formatAge(proc.ageSeconds)}
                      </span>
                    </div>
                    {proc.cwd ? (
                      <div className="break-all pl-5 font-mono text-[11px] text-muted-foreground">in {proc.cwd}</div>
                    ) : null}
                  </div>
                ))}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

type MountVerdict = "ok" | "slow" | "missing" | "hang" | "error" | "unchecked" | "na";

const fsName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

/**
 * A filesystem the login node does not mount either is not offered on this
 * cluster (cat is Capella-only, quokka Alpha-only), so a compute node without
 * it is "n/a", not a problem.
 */
function mountVerdict(mount: Mount, loginMounts: Mount[] | null): MountVerdict {
  if (mount.state === "hang") return "hang";
  if (mount.state === "error") return "error";
  if (mount.state === "unchecked") return "unchecked";
  if (mount.state === "absent") {
    const onLogin = loginMounts?.find((candidate) => candidate.path === mount.path);
    return onLogin && onLogin.state !== "absent" ? "missing" : "na";
  }
  return (mount.ms ?? 0) > 2000 ? "slow" : "ok";
}

const BAD: MountVerdict[] = ["missing", "hang", "error"];

/** "c105: horse, cat" lines for every node with a missing or broken filesystem. */
function mountProblems(host: HostStatus): { node: string; paths: string[] }[] {
  const login = host.mounts.find((node) => node.role === "login")?.mounts ?? null;
  return host.mounts
    .map((node) => ({
      node: node.node,
      paths: node.mounts
        .filter((mount) => BAD.includes(mountVerdict(mount, node.role === "login" ? null : login)))
        .map((mount) => fsName(mount.path)),
    }))
    .filter((entry) => entry.paths.length > 0);
}

const VERDICT_STYLE: Record<MountVerdict, { label: string; className: string }> = {
  ok: { label: "✓", className: "text-emerald-600 dark:text-emerald-400" },
  slow: { label: "slow", className: "text-amber-600 dark:text-amber-400" },
  missing: { label: "✗ missing", className: "font-medium text-red-600 dark:text-red-400" },
  hang: { label: "⏳ hangs", className: "font-medium text-red-600 dark:text-red-400" },
  error: { label: "✗ error", className: "font-medium text-red-600 dark:text-red-400" },
  unchecked: { label: "?", className: "text-amber-600 dark:text-amber-400" },
  na: { label: "—", className: "text-muted-foreground" },
};

function MountCell({ mount, verdict }: { mount: Mount | undefined; verdict: MountVerdict | null }) {
  if (!mount || verdict === null) return <td className="px-2 py-1 text-muted-foreground">?</td>;
  const style = VERDICT_STYLE[verdict];
  const title = [
    mount.path,
    mount.fsType ? `${mount.fsType}${mount.mountPoint && mount.mountPoint !== mount.path ? ` at ${mount.mountPoint}` : ""}` : "not mounted",
    verdict === "na" ? "not offered on this cluster" : null,
    verdict === "unchecked" ? "not checked: the node has no writable /dev/shm or /tmp (disk full?)" : null,
    mount.ms !== null && mount.state !== "absent" && mount.state !== "unchecked" ? `statfs ${mount.ms} ms` : null,
    mount.usedPercent !== null ? `${mount.usedPercent}% used` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <td className={cn("px-2 py-1 text-center", style.className)} title={title}>
      {style.label}
    </td>
  );
}

/** Average GPU utilization and memory per GPU of one node, or null without GPUs. */
function nodeGpuStats(gpus: Gpu[]) {
  if (gpus.length === 0) return null;
  const mean = (values: number[]) => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);
  const util = mean(gpus.flatMap((gpu) => (gpu.utilization === null ? [] : [gpu.utilization])));
  const used = mean(gpus.flatMap((gpu) => (gpu.memoryUsedMiB === null ? [] : [gpu.memoryUsedMiB])));
  const total = mean(gpus.flatMap((gpu) => (gpu.memoryTotalMiB === null ? [] : [gpu.memoryTotalMiB])));
  return { count: gpus.length, util, used, total };
}

function utilTextClass(util: number | null): string {
  if (util === null) return "text-muted-foreground";
  if (util >= 70) return "text-emerald-600 dark:text-emerald-400";
  if (util >= 30) return "text-amber-600 dark:text-amber-400";
  if (util > 0) return "text-orange-600 dark:text-orange-400";
  return "text-red-600 dark:text-red-400";
}

function MountReport({ host }: { host: HostStatus }) {
  if (host.mounts.length === 0) return null;
  const gpusByNode = new Map<string, Gpu[]>();
  for (const gpu of [...host.gpus, ...host.jobs.flatMap((job) => job.gpus)]) {
    gpusByNode.set(gpu.node, [...(gpusByNode.get(gpu.node) ?? []), gpu]);
  }
  const paths = [...new Set(host.mounts.flatMap((node) => node.mounts.map((mount) => mount.path)))];
  const login = host.mounts.find((node) => node.role === "login")?.mounts ?? null;
  const problems = mountProblems(host);
  const unchecked = host.mounts.filter((node) => node.mounts.some((mount) => mount.state === "unchecked")).map((node) => node.node);
  const checked = host.mounts.length - unchecked.length;
  return (
    <div className="rounded-md border border-border bg-background/50 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">Nodes</span>
        {(problems.length > 0 || checked > 0) && (
          <span className={cn("text-xs", problems.length > 0 ? "text-red-600 dark:text-red-400" : "text-muted-foreground")}>
            {problems.length > 0
              ? `${problems.length} node${problems.length === 1 ? "" : "s"} with missing or broken filesystems`
              : `all offered filesystems mounted on ${checked} node${checked === 1 ? "" : "s"}`}
          </span>
        )}
        {unchecked.length > 0 && (
          <span
            className="text-xs text-amber-600 dark:text-amber-400"
            title="The check needs a small temp file; neither /dev/shm nor /tmp took one (disk full?)"
          >
            not checked on {unchecked.join(", ")}: no writable temp dir
          </span>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-muted-foreground">
              <th className="px-2 py-1 text-left font-normal">Node</th>
              <th className="px-2 py-1 text-left font-normal">Jobs</th>
              <th className="px-2 py-1 text-right font-normal" title="Mean utilization over the node's GPUs">
                Avg GPU util
              </th>
              <th className="px-2 py-1 text-right font-normal" title="Mean memory used per GPU">
                Avg GPU memory
              </th>
              {paths.map((path) => (
                <th key={path} className="px-2 py-1 text-center font-mono font-normal">
                  {fsName(path)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {host.mounts.map((node: NodeMounts) => (
              <tr key={node.node}>
                <td className="px-2 py-1 font-mono">
                  {node.node}
                  {node.role === "login" ? <span className="ml-1 text-muted-foreground">(login)</span> : null}
                </td>
                <td className="px-2 py-1 font-mono text-muted-foreground">{node.jobIds.join(", ")}</td>
                {(() => {
                  const stats = nodeGpuStats(gpusByNode.get(node.node) ?? []);
                  if (!stats) {
                    return (
                      <td colSpan={2} className="px-2 py-1 text-right text-muted-foreground">
                        —
                      </td>
                    );
                  }
                  return (
                    <>
                      <td
                        className={cn("px-2 py-1 text-right font-mono tabular-nums", utilTextClass(stats.util))}
                        title={`${stats.count} GPU(s)`}
                      >
                        {stats.util === null ? "?" : `${Math.round(stats.util)}%`}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1 text-right font-mono tabular-nums">
                        {stats.used === null || !stats.total
                          ? "?"
                          : `${(stats.used / 1024).toFixed(1)} / ${Math.round(stats.total / 1024)} GiB · ${Math.round(
                              (stats.used / stats.total) * 100,
                            )}%`}
                      </td>
                    </>
                  );
                })()}
                {node.error && node.mounts.length === 0 ? (
                  <td colSpan={paths.length} className="px-2 py-1 text-destructive">
                    {node.error}
                  </td>
                ) : (
                  paths.map((path) => {
                    const mount = node.mounts.find((candidate) => candidate.path === path);
                    return (
                      <MountCell
                        key={path}
                        mount={mount}
                        verdict={mount ? mountVerdict(mount, node.role === "login" ? null : login) : null}
                      />
                    );
                  })
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

type Filters = { hideRunning: boolean; hidePending: boolean; hideNoJobs: boolean };
const FILTERS_KEY = "bb-gpu-monitor:filters";
const NO_FILTERS: Filters = { hideRunning: false, hidePending: false, hideNoJobs: false };

/** Page filters, kept per browser. */
function useFilters() {
  const [filters, setFilters] = useState<Filters>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(FILTERS_KEY) ?? "{}");
      const value = typeof saved === "object" && saved !== null ? (saved as Partial<Filters>) : {};
      return {
        hideRunning: value.hideRunning === true,
        hidePending: value.hidePending === true,
        hideNoJobs: value.hideNoJobs === true,
      };
    } catch {
      return NO_FILTERS;
    }
  });
  const set = useCallback((key: keyof Filters, on: boolean) => {
    setFilters((current) => {
      const next = { ...current, [key]: on };
      localStorage.setItem(FILTERS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  return { filters, set };
}

/**
 * Hide a polled cluster when nothing in it is left to show: an empty queue
 * with "Hide no jobs", or every job hidden by the running/pending filters.
 * A host that is unreachable or not polled yet stays visible: its queue is
 * unknown.
 */
function hiddenByFilters(host: HostStatus, filters: Filters): boolean {
  if (host.kind !== "cluster" || !host.reachable || host.checkedAt === null) return false;
  if (host.jobs.length === 0) return filters.hideNoJobs;
  return host.jobs.every((job) => (job.state === "PENDING" ? filters.hidePending : filters.hideRunning));
}

function FilterBox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex cursor-pointer select-none items-center gap-1.5 text-sm">
      <Checkbox checked={checked} onCheckedChange={(value) => onChange(value === true)} />
      {label}
    </label>
  );
}

const EXPANDED_KEY = "bb-gpu-monitor:expanded";

/** Expanded host aliases, kept per browser. Hosts start collapsed. */
function useExpanded() {
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "[]");
      return new Set(Array.isArray(saved) ? saved.filter((v): v is string => typeof v === "string") : []);
    } catch {
      return new Set();
    }
  });
  const toggle = useCallback((alias: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(alias)) next.delete(alias);
      else next.add(alias);
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next]));
      return next;
    });
  }, []);
  return { expanded, toggle };
}

function hostSummary(host: HostStatus, now: number): string {
  const running = host.jobs.filter((job) => job.state !== "PENDING");
  const waiting = host.jobs.filter((job) => job.state === "PENDING");
  const gpus = [...host.gpus, ...running.flatMap((job) => job.gpus)];
  const parts: string[] = [];
  if (host.kind === "cluster") {
    if (host.jobs.length === 0) parts.push("no jobs");
    if (running.length > 0) parts.push(`${running.length} running`);
    if (waiting.length > 0) {
      const next = waiting
        .map((job) => parseSlurmTime(job.start))
        .filter((date): date is Date => date !== null)
        .sort((x, y) => x.getTime() - y.getTime())[0];
      parts.push(`${waiting.length} pending${next ? ` (next ${relative(next, now)})` : ""}`);
    }
  }
  if (gpus.length > 0) {
    const avg = Math.round(gpus.reduce((sum, gpu) => sum + (gpu.utilization ?? 0), 0) / gpus.length);
    parts.push(`${gpus.length} GPUs · avg ${avg}%`);
  }
  return parts.join(" · ");
}

function MountBadge({ host }: { host: HostStatus }) {
  const problems = mountProblems(host);
  if (problems.length === 0) return null;
  const text = problems.map((entry) => `${entry.node}: ${entry.paths.join(", ")}`).join("; ");
  return (
    <span
      className="rounded bg-red-500/15 px-1.5 py-0.5 text-[11px] font-medium text-red-600 dark:text-red-400"
      title={`Missing or broken workspaces — ${text}`}
    >
      ⚠ workspaces: {problems.length} node{problems.length === 1 ? "" : "s"}
    </span>
  );
}

function HostCard({
  host,
  now,
  expanded,
  onToggle,
  refreshing,
  onRefresh,
  filters,
}: {
  host: HostStatus;
  now: number;
  expanded: boolean;
  onToggle: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  filters: Filters;
}) {
  const checked = host.checkedAt === null ? null : new Date(host.checkedAt);
  const status = host.stale
    ? "paused"
    : host.checkedAt === null
      ? "checking"
      : host.reachable
        ? "available"
        : "unavailable";
  const retryAt = host.retryAt === null ? null : new Date(host.retryAt);
  const running = host.jobs.filter((job) => job.state !== "PENDING");
  const waiting = host.jobs.filter((job) => job.state === "PENDING");
  return (
    <section className="rounded-lg border border-border bg-card">
      <div className="flex items-center rounded-lg hover:bg-muted/40">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex min-w-0 flex-1 flex-wrap items-center gap-2 rounded-lg py-3 pl-4 pr-2 text-left"
      >
        <Icon
          name="ChevronUp"
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform", !expanded && "rotate-180")}
        />
        <span
          className={cn(
            "size-2.5 rounded-full",
            status === "available"
              ? "bg-emerald-500"
              : status === "unavailable"
                ? "bg-red-500"
                : status === "paused"
                  ? "bg-amber-500"
                  : "animate-pulse bg-muted-foreground",
          )}
          aria-label={status}
        />
        <span className="font-mono text-sm font-semibold">{host.alias}</span>
        <span className="rounded border border-border px-1.5 text-[11px] text-muted-foreground">{host.kind}</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {status === "available" || (status === "paused" && host.reachable) ? hostSummary(host, now) : status}
        </span>
        <MountBadge host={host} />
        {host.backgroundOff ? (
          <span
            className="rounded bg-orange-500/15 px-1.5 py-0.5 text-[11px] font-medium text-orange-600 dark:text-orange-400"
            title={`Background polling is off for this server: ${host.backgroundOff}`}
          >
            background off
          </span>
        ) : null}
        {host.stale ? (
          <span
            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400"
            title="Polling is paused for this login server; the data below is from the last successful poll."
          >
            paused{retryAt ? ` until ${absolute(retryAt).split(", ").pop()}` : ""} · last data
          </span>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground">
          {checked ? `checked ${relative(checked, now)}` : ""}
          {host.durationMs !== null ? ` · ${(host.durationMs / 1000).toFixed(1)}s` : ""}
        </span>
      </button>
      <span className="mr-2 shrink-0" title={refreshing ? `Refreshing ${host.alias}…` : `Refresh only ${host.alias}`}>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label={`Refresh ${host.alias}`}
        >
          <Icon name="RotateCcw" className={cn("size-4", refreshing && "animate-spin")} />
        </Button>
      </span>
      </div>
      {host.backgroundOff ? (
        <p className="break-words px-4 pb-1 text-xs text-orange-600 dark:text-orange-400">
          Background polling off: {host.backgroundOff}
        </p>
      ) : null}
      {host.error ? (
        <p
          className={cn(
            "break-words px-4 pb-3 text-xs",
            host.stale ? "text-amber-600 dark:text-amber-400" : "text-destructive",
          )}
        >
          {host.error}
        </p>
      ) : null}
      {expanded ? (
        <div className="space-y-3 px-4 pb-4">
          <MountReport host={host} />
          {host.kind === "cluster" && host.reachable ? (
            <>
              {host.jobs.length === 0 ? <p className="text-sm text-muted-foreground">No jobs in the queue.</p> : null}
              {[...(filters.hideRunning ? [] : running), ...(filters.hidePending ? [] : waiting)].map((job) => (
                <JobCard key={job.id} job={job} now={now} />
              ))}
              {(filters.hideRunning && running.length > 0) || (filters.hidePending && waiting.length > 0) ? (
                <p className="text-xs text-muted-foreground">
                  Hidden by filters:{" "}
                  {[
                    filters.hideRunning && running.length > 0 ? `${running.length} running` : "",
                    filters.hidePending && waiting.length > 0 ? `${waiting.length} pending` : "",
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </p>
              ) : null}
            </>
          ) : null}
          {host.gpus.length > 0 ? <GpuGrid gpus={host.gpus} /> : null}
        </div>
      ) : null}
    </section>
  );
}

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

const AUTO_KEY = "bb-gpu-monitor:auto-refresh";

/**
 * Page-driven auto-refresh: runs only while this page is open and visible, so
 * a closed lid, a hidden tab or a closed page never polls. The server still
 * applies every pause (penalties, hung accounts and nodes, sleep checks).
 */
function useAutoRefresh(snapshot: Snapshot | null, refresh: () => void) {
  const [enabled, setEnabled] = useState(() => localStorage.getItem(AUTO_KEY) !== "off");
  const toggle = useCallback((on: boolean) => {
    localStorage.setItem(AUTO_KEY, on ? "on" : "off");
    setEnabled(on);
  }, []);
  const latest = useRef({ snapshot, refresh });
  latest.current = { snapshot, refresh };
  const minutes = snapshot?.autoRefreshMinutes ?? 0;
  useEffect(() => {
    if (!enabled || minutes <= 0) return;
    const tick = () => {
      const { snapshot: snap, refresh: run } = latest.current;
      if (!snap || snap.refreshing || document.visibilityState !== "visible") return;
      const last = snap.lastRefreshAt ? new Date(snap.lastRefreshAt).getTime() : 0;
      if (Date.now() - last >= minutes * 60_000) run();
    };
    tick();
    const timer = setInterval(tick, 15_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [enabled, minutes]);
  return { enabled, toggle, minutes };
}

type View = "hosts" | "nodes";
const VIEW_KEY = "bb-gpu-monitor:view";

/** The page view, kept per browser: host cards, or the node board. */
function useView() {
  const [view, setView] = useState<View>(() => (localStorage.getItem(VIEW_KEY) === "nodes" ? "nodes" : "hosts"));
  const change = useCallback((next: View) => {
    localStorage.setItem(VIEW_KEY, next);
    setView(next);
  }, []);
  return { view, change };
}

/** The node board and wait queue; loaded only while the Nodes view is open. */
function useBoard(enabled: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [board, setBoard] = useState<BoardView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    if (!enabled) return;
    rpc.call("board").then(
      (result) => {
        setBoard(result);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, enabled]);
  useEffect(() => load(), [load]);
  useRealtime("gpu-monitor-changed", load);
  return { board, error };
}

const PILL = "rounded px-1.5 py-0.5 text-[11px] font-medium";
const TONE = {
  good: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  info: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  warn: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  bad: "bg-red-500/15 text-red-600 dark:text-red-400",
  muted: "bg-muted text-muted-foreground",
};

/** A thread by its title; opens the thread. */
function ThreadName({ threadId, titles }: { threadId: string; titles: Record<string, string> }) {
  const navigate = useBbNavigate();
  return (
    <button
      type="button"
      className="min-w-0 truncate text-left font-medium underline-offset-2 hover:underline"
      title={`Open thread ${threadId}`}
      onClick={() => navigate.toThread(threadId)}
    >
      {titles[threadId] ?? threadId}
    </button>
  );
}

/** Time of day today, short date and time otherwise. */
function shortTime(date: Date, now: number): string {
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Who has the node: the busy pill, the reservation with its thread, the processes. */
function NodeUse({ node, titles, now }: { node: BoardNode; titles: Record<string, string>; now: number }) {
  const [label, tone, hint]: [string, keyof typeof TONE, string] = node.free
    ? ["free", "good", "Healthy, idle in two polls and not reserved"]
    : node.busy === "idle"
      ? [
          "idle",
          "muted",
          node.reservation || node.stale || node.health !== "ok"
            ? "No GPU process at the last read"
            : "No GPU process; free once a second poll confirms it",
        ]
      : node.busy === "ours"
        ? ["ours", "info", "Processes of the monitored account: on the GPUs, or working without them yet"]
        : node.busy === "foreign"
          ? ["foreign", "warn", "GPU use by other users"]
          : ["unknown", "muted", "Occupancy could not be read"];
  const reservation = node.reservation;
  const expires = reservation ? new Date(reservation.expiresAt) : null;
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className={cn(PILL, TONE[tone])} title={hint}>
          {label}
        </span>
        {reservation && expires ? (
          <>
            <span className="text-muted-foreground">reserved</span>
            {reservation.threadId ? <ThreadName threadId={reservation.threadId} titles={titles} /> : <span>manually</span>}
            <span className="whitespace-nowrap text-muted-foreground">
              {expires.getTime() > now ? `until ${shortTime(expires, now)}` : "past its time"}
            </span>
          </>
        ) : null}
      </div>
      {reservation?.note ? <div className="break-words text-muted-foreground">{reservation.note}</div> : null}
      {node.occupant ? (
        <div className="truncate font-mono text-[11px] text-muted-foreground" title={node.occupant}>
          {node.occupant}
        </div>
      ) : null}
    </div>
  );
}

function NodeHolder({ node, now }: { node: BoardNode; now: number }) {
  if (node.holder === null) return <span className="text-muted-foreground">no holder job</span>;
  const ends = node.holderEndsAt === null ? null : new Date(node.holderEndsAt);
  return (
    <div className="min-w-0">
      <div className="truncate" title={ends ? absolute(ends) : "The job reports no time limit"}>
        <span className={cn(node.holderEndsSoon && "font-medium text-amber-600 dark:text-amber-400")}>
          {ends ? (ends.getTime() > now ? relative(ends, now) : "ended") : "no end"}
        </span>
        {ends ? <span className="text-muted-foreground"> · {shortTime(ends, now)}</span> : null}
      </div>
      <div className="truncate text-muted-foreground" title={`Job ${node.holder.jobId} of ${node.alias}`}>
        {node.holder.name} · {node.alias}
      </div>
    </div>
  );
}

// One grid for the header and every row: five columns from `sm` up; on a
// phone three, with the use and the holder on their own lines below.
const NODE_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-3 gap-y-1 px-3 py-2 sm:grid-cols-[6rem_4.5rem_5.5rem_minmax(0,1fr)_minmax(0,13rem)]";

function NodeRow({ node, titles, now }: { node: BoardNode; titles: Record<string, string>; now: number }) {
  const missing = node.gpusExpected !== null && node.gpusSeen < node.gpusExpected;
  return (
    <div role="row" className={cn(NODE_GRID, node.stale && "opacity-60")}>
      <div role="cell" className="min-w-0">
        <div className="truncate font-mono text-sm font-medium">{node.node}</div>
        <div className="truncate text-[11px] text-muted-foreground">{node.cluster}</div>
      </div>
      <div role="cell" className="whitespace-nowrap text-right sm:text-left">
        <span className={cn("font-mono tabular-nums", missing && "font-medium text-red-600 dark:text-red-400")}>
          {node.gpusSeen}/{node.gpusExpected ?? "?"}
        </span>
        <div className="text-[11px] text-muted-foreground">{node.gpuModel?.split("-")[0] ?? "GPU"}</div>
      </div>
      <div role="cell" className="flex flex-col items-end gap-1 sm:items-start">
        <span
          className={cn(PILL, TONE[node.health === "ok" ? "good" : node.health === "degraded" ? "bad" : "muted"])}
          title={node.healthReason ?? "Every allocated GPU is visible and nvidia-smi reports no error"}
        >
          {node.health}
        </span>
        {node.stale ? (
          <span className={cn(PILL, TONE.warn)} title="The host is unreachable or was not polled lately">
            stale
          </span>
        ) : null}
      </div>
      <div role="cell" className="col-span-3 min-w-0 sm:col-span-1">
        <NodeUse node={node} titles={titles} now={now} />
        {node.health !== "ok" && node.healthReason ? (
          <div
            className={cn(
              "break-words text-[11px]",
              node.health === "degraded" ? "text-red-600 dark:text-red-400" : "text-muted-foreground",
            )}
          >
            {node.healthReason}
          </div>
        ) : null}
      </div>
      <div role="cell" className="col-span-3 min-w-0 sm:col-span-1">
        <NodeHolder node={node} now={now} />
      </div>
    </div>
  );
}

function waitWants(entry: WaitEntry): string {
  return [
    `${entry.gpus}+ GPU${entry.gpus === 1 ? "" : "s"}`,
    entry.kind,
    entry.hosts ? `on ${entry.hosts.join(", ")}` : null,
    entry.minHours !== null ? `holder ${entry.minHours}+ h` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** The node board: one row per node of a holder job, and the wait queue below. */
function NodesView({ board, error, now }: { board: BoardView | null; error: string | null; now: number }) {
  if (board === null) {
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  }
  const free = board.nodes.filter((node) => node.free).length;
  const reserved = board.nodes.filter((node) => node.reservation !== null).length;
  const stale = board.nodes.filter((node) => node.stale).length;
  return (
    <div className="space-y-3">
      <section className="rounded-lg border border-border bg-card text-xs">
        <div className="flex flex-wrap items-baseline gap-x-2 px-3 pb-1 pt-2.5">
          <span className="text-sm font-medium">Nodes</span>
          <span className="text-muted-foreground">
            {board.nodes.length} in running jobs · {free} free · {reserved} reserved
            {stale > 0 ? ` · ${stale} stale` : ""}
          </span>
        </div>
        {board.nodes.length === 0 ? (
          <p className="px-3 pb-3 text-sm text-muted-foreground">
            No running job of a monitored account holds a node in the last snapshot.
          </p>
        ) : (
          <div role="table" aria-label="GPU nodes" className="divide-y divide-border">
            <div role="row" className={cn(NODE_GRID, "hidden py-1 text-muted-foreground sm:grid")}>
              <div role="columnheader">Node</div>
              <div role="columnheader">GPUs</div>
              <div role="columnheader">Health</div>
              <div role="columnheader">Use</div>
              <div role="columnheader">Holder until</div>
            </div>
            {board.nodes.map((node) => (
              <NodeRow key={`${node.alias}/${node.node}`} node={node} titles={board.threadTitles} now={now} />
            ))}
          </div>
        )}
      </section>
      <section className="rounded-lg border border-border bg-card text-xs">
        <div className="flex flex-wrap items-baseline gap-x-2 px-3 pb-1 pt-2.5">
          <span className="text-sm font-medium">Wait queue</span>
          <span className="text-muted-foreground">
            {board.queue.length === 0
              ? "nobody is waiting for a node"
              : `${board.queue.length} thread${board.queue.length === 1 ? "" : "s"}, first come first served`}
          </span>
        </div>
        {board.queue.length > 0 ? (
          <div className="divide-y divide-border">
            {board.queue.map((entry) => (
              <div key={entry.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2">
                <span className="font-mono text-muted-foreground">{entry.id}</span>
                <ThreadName threadId={entry.threadId} titles={board.threadTitles} />
                <span>{waitWants(entry)}</span>
                <span className="text-muted-foreground">since {relative(new Date(entry.createdAt), now)}</span>
                {entry.note ? <span className="w-full break-words text-muted-foreground">{entry.note}</span> : null}
              </div>
            ))}
          </div>
        ) : (
          <div className="pb-1.5" />
        )}
      </section>
    </div>
  );
}

function GpuPage() {
  const { snapshot, error, refresh, autoRefresh, refreshHost } = useSnapshot();
  const now = useNow(30_000);
  const { expanded, toggle } = useExpanded();
  const { filters, set } = useFilters();
  const { view, change } = useView();
  const nodes = useBoard(view === "nodes");
  const auto = useAutoRefresh(snapshot, autoRefresh);
  const visibleHosts = snapshot?.hosts.filter((host) => !hiddenByFilters(host, filters)) ?? [];
  const hiddenHosts = view === "hosts" ? (snapshot?.hosts.length ?? 0) - visibleHosts.length : 0;
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-4xl space-y-2 px-4 pb-6 pt-3 md:px-5 md:pt-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <div role="group" aria-label="View" className="flex items-center gap-0.5">
            {(["hosts", "nodes"] as const).map((name) => (
              <Button key={name} variant="ghost" size="sm" aria-pressed={view === name} onClick={() => change(name)}>
                {name === "hosts" ? "Hosts" : "Nodes"}
              </Button>
            ))}
          </div>
          {view === "hosts" ? (
            <>
              <FilterBox label="Hide running" checked={filters.hideRunning} onChange={(on) => set("hideRunning", on)} />
              <FilterBox label="Hide pending" checked={filters.hidePending} onChange={(on) => set("hidePending", on)} />
              <FilterBox label="Hide no jobs" checked={filters.hideNoJobs} onChange={(on) => set("hideNoJobs", on)} />
            </>
          ) : null}
          {auto.minutes > 0 ? (
            <FilterBox
              label={`Auto-refresh every ${auto.minutes} min`}
              checked={auto.enabled}
              onChange={auto.toggle}
            />
          ) : null}
          {hiddenHosts > 0 ? (
            <span className="text-xs text-muted-foreground">
              {hiddenHosts} host{hiddenHosts === 1 ? "" : "s"} hidden by filters
            </span>
          ) : null}
          <span
            className="ml-auto"
            title={snapshot?.lastRefreshAt ? `Last refresh ${relative(new Date(snapshot.lastRefreshAt), now)}` : "Never refreshed"}
          >
            <Button variant="outline" size="sm" onClick={refresh} disabled={snapshot?.refreshing}>
              <Icon name="RotateCcw" className={cn("size-4", snapshot?.refreshing && "animate-spin")} />
              {snapshot?.refreshing ? "Refreshing" : "Refresh"}
            </Button>
          </span>
        </div>
        {snapshot?.background.waiting && snapshot.background.minutes > 0 ? (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            Background refresh waiting: {snapshot.background.waiting}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {snapshot?.notice ? (
          <p role="status" className="text-sm text-amber-600 dark:text-amber-400">
            {snapshot.notice}
          </p>
        ) : null}
        {view === "nodes" ? (
          <NodesView board={nodes.board} error={nodes.error} now={now} />
        ) : snapshot === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : snapshot.hosts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            {snapshot.lastRefreshAt === null && !snapshot.refreshing ? (
              <>Press Refresh to load GPU status.</>
            ) : (
              <>
                No hosts yet. Add <code># gpu-monitor</code> inside a <code>Host</code> block of your SSH config.
              </>
            )}
          </div>
        ) : (
          visibleHosts.map((host) => (
            <HostCard
              key={host.alias}
              host={host}
              now={now}
              expanded={expanded.has(host.alias)}
              onToggle={() => toggle(host.alias)}
              refreshing={snapshot.refreshingAliases.includes(host.alias)}
              onRefresh={() => refreshHost(host.alias)}
              filters={filters}
            />
          ))
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "gpus",
    title: "GPUs",
    icon: "ChartColumn",
    path: "gpus",
    component: GpuPage,
  });
});
