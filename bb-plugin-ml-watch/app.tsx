// bb-plugin-ml-watch — the "ML runs" page.
//
// All data comes from server.ts over RPC; the server's "ml-watch-changed"
// signal triggers a refetch after every check. Charts are drawn here from the
// wandb history the server caches (wandb.ai refuses to be framed); the run
// links to the full wandb page.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { definePluginApp, UrlLink, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { Chart, Gpu, History, Progress, Run, RunStatus, rpcContract, Snapshot } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const CHANGED = "ml-watch-changed";
const PANEL = "runs";

// --- data -------------------------------------------------------------------

function useSnapshot() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const settle = useCallback((promise: Promise<Snapshot>) => {
    promise.then(
      (result) => {
        setSnapshot(result);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, []);
  const load = useCallback(() => settle(rpc.call("snapshot", null)), [rpc, settle]);
  useEffect(load, [load]);
  useRealtime(CHANGED, load);
  return {
    snapshot,
    error,
    refresh: (id: string | null) => settle(rpc.call("refresh", { id })),
    archive: (id: string, archived: boolean) => settle(rpc.call("archive", { id, archived })),
    remove: (id: string) => settle(rpc.call("remove", { id })),
  };
}

function useHistory(id: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [history, setHistory] = useState<History | null>(null);
  const load = useCallback(() => {
    rpc.call("history", { id }).then(setHistory, () => setHistory(null));
  }, [rpc, id]);
  useEffect(() => {
    setHistory(null);
    load();
  }, [load]);
  useRealtime(CHANGED, load);
  return history;
}

function useNow(intervalMs = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

// --- formatting ---------------------------------------------------------------

function ago(iso: string | null, now: number): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return "just now";
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min ago`;
  return `${Math.floor(h / 24)} d ago`;
}

function duration(fromIso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(fromIso)) / 1000));
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatValue(value: number): string {
  const abs = Math.abs(value);
  if (abs !== 0 && (abs >= 1e5 || abs < 1e-3)) return value.toExponential(2);
  if (abs >= 1000) return value.toLocaleString(undefined, { maximumFractionDigits: 0 });
  return value.toPrecision(4).replace(/\.?0+$/, "");
}

function formatStep(step: number): string {
  if (step >= 1e6) return `${+(step / 1e6).toFixed(1)}M`;
  if (step >= 1e3) return `${+(step / 1e3).toFixed(1)}k`;
  return String(step);
}

const wandbLink = (run: Run, appUrl: string) =>
  run.wandb ? `${appUrl}/${run.wandb.entity}/${run.wandb.project}/runs/${run.wandb.runId}` : null;

// --- status -----------------------------------------------------------------

const STATUS_STYLE: Record<RunStatus, { icon: string; label: string; className: string }> = {
  preparing: { icon: "Clock", label: "Preparing", className: "bg-sky-500/15 text-sky-700 dark:text-sky-300" },
  running: { icon: "Circle", label: "Running", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" },
  fixed: { icon: "RotateCcw", label: "Fixed", className: "bg-violet-500/15 text-violet-700 dark:text-violet-300" },
  finished: { icon: "CircleCheck", label: "Finished", className: "bg-muted text-muted-foreground" },
  crashed: { icon: "CircleX", label: "Crashed", className: "bg-red-500/15 text-red-700 dark:text-red-300" },
};

function StatusBadge({ status }: { status: RunStatus }) {
  const style = STATUS_STYLE[status];
  return (
    <span className={cn("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium", style.className)}>
      <Icon name={style.icon} className={cn("size-3", isLive(status) && "animate-pulse")} />
      {style.label}
    </span>
  );
}

// --- GPUs (same presentation as the GPU Monitor plugin) ---------------------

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
      : gpu.memoryUsedMiB !== null
        ? `${(gpu.memoryUsedMiB / 1024).toFixed(1)} GiB`
        : "";
  return (
    <div className="flex items-center gap-2 text-xs" title={`${gpu.node} GPU ${gpu.index} · ${gpu.name} · ${gpu.utilization ?? "?"}% · ${mem}`}>
      <span className="w-4 shrink-0 text-right font-mono text-muted-foreground">{gpu.index}</span>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full", utilClass(gpu.utilization))} style={{ width: `${Math.max(util, 2)}%` }} />
      </div>
      <span className="w-9 shrink-0 text-right font-mono tabular-nums">{gpu.utilization ?? "?"}%</span>
      <span className="w-24 shrink-0 text-right font-mono tabular-nums text-muted-foreground">{mem}</span>
    </div>
  );
}

function GpuGrid({ gpus }: { gpus: Gpu[] }) {
  const byNode = new Map<string, Gpu[]>();
  for (const gpu of gpus) byNode.set(gpu.node, [...(byNode.get(gpu.node) ?? []), gpu]);
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      {[...byNode].map(([node, list]) => {
        const avg = Math.round(list.reduce((s, g) => s + (g.utilization ?? 0), 0) / list.length);
        return (
          <div key={node} className="rounded-md border border-border p-2.5">
            <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
              <span className="font-mono font-medium">{node}</span>
              <span className="truncate text-muted-foreground">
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

// --- charts -----------------------------------------------------------------

/** Categorical slots in fixed order (reference palette, light / dark steps). */
const SERIES = [
  { stroke: "stroke-[#2a78d6] dark:stroke-[#3987e5]", fill: "fill-[#2a78d6] dark:fill-[#3987e5]", bg: "bg-[#2a78d6] dark:bg-[#3987e5]" },
  { stroke: "stroke-[#eb6834] dark:stroke-[#d95926]", fill: "fill-[#eb6834] dark:fill-[#d95926]", bg: "bg-[#eb6834] dark:bg-[#d95926]" },
  { stroke: "stroke-[#1baf7a] dark:stroke-[#199e70]", fill: "fill-[#1baf7a] dark:fill-[#199e70]", bg: "bg-[#1baf7a] dark:bg-[#199e70]" },
  { stroke: "stroke-[#eda100] dark:stroke-[#c98500]", fill: "fill-[#eda100] dark:fill-[#c98500]", bg: "bg-[#eda100] dark:bg-[#c98500]" },
];

function niceTicks(min: number, max: number, count: number): number[] {
  if (!(max > min)) return [min];
  // d3's tickIncrement: round the raw step to the nearest 1, 2 or 5 × 10^n.
  const raw = (max - min) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const error = raw / power;
  const step = power * (error >= Math.sqrt(50) ? 10 : error >= Math.sqrt(10) ? 5 : error >= Math.sqrt(2) ? 2 : 1);
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(+v.toPrecision(12));
  return ticks;
}

function logTicks(min: number, max: number): number[] {
  const ticks: number[] = [];
  for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e++) {
    for (const m of [1, 2, 5]) {
      const v = m * 10 ** e;
      if (v >= min && v <= max) ticks.push(v);
    }
  }
  return ticks.length > 6 ? ticks.filter((v) => Math.abs(Math.log10(v) % 1) < 1e-9) : ticks;
}

/** Index of the point whose step is closest to `step` (points sorted by step). */
function nearest(points: Array<[number, number]>, step: number): number {
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid]![0] < step) lo = mid;
    else hi = mid;
  }
  return Math.abs(points[lo]![0] - step) <= Math.abs(points[hi]![0] - step) ? lo : hi;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

const HEIGHT = 190;
const M = { left: 48, right: 12, top: 10, bottom: 22 };

function LineChart({ chart }: { chart: Chart }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const series = chart.series.filter((s) => s.points.length > 0);
  const all = series.flatMap((s) => s.points);
  const positive = all.length > 0 && all.every(([, v]) => v > 0);
  const range = useMemo(() => {
    const ys = all.map(([, v]) => v);
    return { min: Math.min(...ys), max: Math.max(...ys) };
  }, [all]);
  // Loss curves that span decades read better on a log axis.
  const autoLog = positive && range.max / range.min > 50;
  const [logOverride, setLogOverride] = useState<boolean | null>(null);
  const log = positive && (logOverride ?? autoLog);
  const [hover, setHover] = useState<number | null>(null);

  const header = (
    <div className="mb-1 flex items-center gap-2">
      <span className="min-w-0 flex-1 truncate text-xs font-medium" title={chart.title}>
        {chart.title}
      </span>
      {positive ? (
        <button
          type="button"
          onClick={() => setLogOverride(!log)}
          className={cn(
            "rounded px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:bg-muted",
            log && "bg-muted text-foreground",
          )}
          aria-pressed={log}
          title="Logarithmic y axis"
        >
          log
        </button>
      ) : null}
    </div>
  );

  if (series.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-card p-3">
        {header}
        <div className="flex h-[190px] items-center justify-center text-xs text-muted-foreground">No points yet</div>
      </div>
    );
  }

  const steps = all.map(([s]) => s);
  const x0 = Math.min(...steps);
  const x1 = Math.max(...steps) === x0 ? x0 + 1 : Math.max(...steps);
  const pad = log ? 0 : (range.max - range.min) * 0.05 || Math.abs(range.max) * 0.05 || 1;
  const y0 = log ? range.min : range.min - pad;
  const y1 = log ? (range.max === range.min ? range.max * 1.1 : range.max) : range.max + pad;
  const plotW = Math.max(10, width - M.left - M.right);
  const plotH = HEIGHT - M.top - M.bottom;
  const sx = (step: number) => M.left + ((step - x0) / (x1 - x0)) * plotW;
  const sy = (v: number) =>
    M.top + plotH - (log ? (Math.log10(v) - Math.log10(y0)) / (Math.log10(y1) - Math.log10(y0) || 1) : (v - y0) / (y1 - y0)) * plotH;
  const yTicks = log ? logTicks(y0, y1) : niceTicks(y0, y1, 4);
  const xTicks = niceTicks(x0, x1, Math.max(2, Math.floor(plotW / 90)));

  const onMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const step = x0 + ((x - M.left) / plotW) * (x1 - x0);
    setHover(Math.min(x1, Math.max(x0, step)));
  };
  const hovered =
    hover === null
      ? null
      : series.map((s, i) => ({ key: s.key, slot: i, point: s.points[nearest(s.points, hover)]! }));
  const hoverStep = hovered ? hovered[0]!.point[0] : null;
  const tipLeft = hoverStep !== null && sx(hoverStep) > width / 2;

  return (
    <div className="rounded-lg border border-border bg-card p-3">
      {header}
      <div ref={ref} className="relative">
        {width > 0 ? (
          <svg
            width={width}
            height={HEIGHT}
            className="block touch-none select-none"
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
            role="img"
            aria-label={`${chart.title}: ${series.map((s) => `${s.key} last ${formatValue(s.points[s.points.length - 1]![1])}`).join(", ")}`}
          >
            {yTicks.map((v) => (
              <g key={`y${v}`}>
                <line x1={M.left} x2={width - M.right} y1={sy(v)} y2={sy(v)} className="stroke-border" strokeWidth={1} />
                <text x={M.left - 6} y={sy(v)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px] tabular-nums">
                  {formatValue(v)}
                </text>
              </g>
            ))}
            {xTicks.map((v) => (
              <text key={`x${v}`} x={sx(v)} y={HEIGHT - 6} textAnchor="middle" className="fill-muted-foreground text-[10px] tabular-nums">
                {formatStep(v)}
              </text>
            ))}
            {series.map((s, i) => (
              <polyline
                key={s.key}
                points={s.points.map(([step, v]) => `${sx(step).toFixed(1)},${sy(v).toFixed(1)}`).join(" ")}
                fill="none"
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
                className={SERIES[i % SERIES.length]!.stroke}
              />
            ))}
            {hovered && hoverStep !== null ? (
              <g>
                <line x1={sx(hoverStep)} x2={sx(hoverStep)} y1={M.top} y2={M.top + plotH} className="stroke-muted-foreground/50" strokeWidth={1} />
                {hovered.map((h) => (
                  <circle
                    key={h.key}
                    cx={sx(h.point[0])}
                    cy={sy(h.point[1])}
                    r={4}
                    strokeWidth={2}
                    className={cn("stroke-card", SERIES[h.slot % SERIES.length]!.fill)}
                  />
                ))}
              </g>
            ) : null}
          </svg>
        ) : (
          <div style={{ height: HEIGHT }} />
        )}
        {hovered && hoverStep !== null ? (
          <div
            className="pointer-events-none absolute top-1 z-10 rounded-md border border-border bg-popover px-2 py-1.5 text-[11px] text-popover-foreground shadow-md"
            style={tipLeft ? { right: width - sx(hoverStep) + 10 } : { left: sx(hoverStep) + 10 }}
          >
            <div className="mb-0.5 text-muted-foreground">step {hoverStep.toLocaleString()}</div>
            {hovered.map((h) => (
              <div key={h.key} className="flex items-center gap-1.5 whitespace-nowrap">
                <span className={cn("inline-block h-0.5 w-3 rounded", SERIES[h.slot % SERIES.length]!.bg)} />
                <span className="text-muted-foreground">{h.key}</span>
                <span className="ml-auto pl-2 font-mono tabular-nums">{formatValue(h.point[1])}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      {/* Legend with the latest value: always present for two or more series. */}
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
        {series.map((s, i) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            {series.length > 1 ? <span className={cn("inline-block h-0.5 w-3 rounded", SERIES[i % SERIES.length]!.bg)} /> : null}
            <span className="text-muted-foreground">{series.length > 1 ? s.key : "last"}</span>
            <span className="font-mono tabular-nums">{formatValue(s.points[s.points.length - 1]![1])}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function Charts({ run }: { run: Run }) {
  const history = useHistory(run.id);
  if (!run.wandb) {
    return (
      <Empty>
        No wandb run linked, so there are no charts. Agents add one with{" "}
        <code>bb ml-watch update {run.id} --wandb &lt;url&gt;</code>; a wandb URL printed in the log is picked up automatically.
      </Empty>
    );
  }
  if (history === null) return <Empty>{run.observed.wandbError ?? "Loading metrics…"}</Empty>;
  if (history.charts.length === 0) {
    return (
      <Empty>
        No loss metrics found yet. Choose charts with <code>bb ml-watch update {run.id} --charts &quot;train/loss+val/loss,val/acc&quot;</code>.
      </Empty>
    );
  }
  return (
    <div className="grid gap-3 xl:grid-cols-2">
      {history.charts.map((chart) => (
        <LineChart key={chart.title + chart.series.map((s) => s.key).join()} chart={chart} />
      ))}
    </div>
  );
}

// --- progress -----------------------------------------------------------------

function hms(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Progress advanced from the last check to now while the run is live. */
function liveProgress(run: Run, now: number): Progress | null {
  const p = run.progress;
  if (!p) return null;
  if (!isLive(run.status)) return p;
  const drift = Math.max(0, (now - Date.parse(p.at)) / 1000);
  return {
    ...p,
    elapsedSec: p.elapsedSec === null ? null : p.elapsedSec + drift,
    etaSec: p.etaSec === null ? null : Math.max(0, p.etaSec - drift),
    limitLeftSec: p.limitLeftSec === null ? null : Math.max(0, p.limitLeftSec - drift),
  };
}

function Bar({ percent, className }: { percent: number; className?: string }) {
  return (
    <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100}>
      <div className={cn("h-full rounded-full", className ?? "bg-primary")} style={{ width: `${Math.min(100, Math.max(percent, 1))}%` }} />
    </div>
  );
}

const SOURCE: Record<NonNullable<Progress["totalSource"]>, string> = {
  manual: "set by agent",
  config: "from wandb config",
  command: "from command",
};

function ProgressPanel({ run, now }: { run: Run; now: number }) {
  const p = liveProgress(run, now);
  if (!p || (p.percent === null && p.elapsedSec === null)) return null;
  const done = run.status === "finished";
  const percent = done ? 100 : p.percent;
  const finishAt = p.etaSec !== null && isLive(run.status) ? new Date(now + p.etaSec * 1000) : null;
  const overLimit = p.etaSec !== null && p.limitLeftSec !== null && p.etaSec > p.limitLeftSec;
  const timeTotal = p.elapsedSec !== null && p.limitLeftSec !== null ? p.elapsedSec + p.limitLeftSec : null;
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-3">
      {percent !== null ? (
        <div className="flex items-center gap-3">
          <span className="w-12 shrink-0 text-[11px] uppercase tracking-wide text-muted-foreground">Steps</span>
          <Bar percent={percent} className={run.status === "crashed" ? "bg-red-500/70" : done ? "bg-muted-foreground/50" : "bg-primary"} />
          <span className="w-14 shrink-0 text-right font-mono text-sm tabular-nums">{percent.toFixed(1)}%</span>
        </div>
      ) : null}
      {timeTotal !== null && p.elapsedSec !== null ? (
        <div className="flex items-center gap-3">
          <span className="w-12 shrink-0 text-[11px] uppercase tracking-wide text-muted-foreground">Limit</span>
          <Bar percent={(p.elapsedSec / timeTotal) * 100} className={overLimit ? "bg-amber-500" : "bg-sky-500/70"} />
          <span className="w-14 shrink-0 text-right font-mono text-sm tabular-nums">{((p.elapsedSec / timeTotal) * 100).toFixed(0)}%</span>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {p.step !== null ? (
          <span>
            step <span className="font-mono tabular-nums text-foreground">{p.step.toLocaleString()}</span>
            {p.totalSteps ? (
              <>
                {" / "}
                <span className="font-mono tabular-nums text-foreground">{p.totalSteps.toLocaleString()}</span>
                {p.totalSource ? ` (${SOURCE[p.totalSource]})` : ""}
                {run.observed.wandb && run.observed.wandb.stepKey !== "_step" ? ` · step from ${run.observed.wandb.stepKey}` : ""}
              </>
            ) : (
              " · total unknown: pass --total-steps"
            )}
          </span>
        ) : null}
        {p.elapsedSec !== null ? (
          <span>
            elapsed <span className="text-foreground">{hms(p.elapsedSec)}</span>
          </span>
        ) : null}
        {p.etaSec !== null && finishAt ? (
          <span>
            ETA <span className="text-foreground">{hms(p.etaSec)}</span> ·{" "}
            {finishAt.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}
          </span>
        ) : null}
        {p.limitLeftSec !== null ? (
          <span className={overLimit ? "text-amber-700 dark:text-amber-300" : undefined}>
            Slurm limit left <span className={overLimit ? undefined : "text-foreground"}>{hms(p.limitLeftSec)}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}

// --- layout pieces ------------------------------------------------------------

function Empty({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-baseline gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
        {aside ? <span className="text-xs text-muted-foreground">{aside}</span> : null}
      </div>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="truncate text-sm">{children}</div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-7 shrink-0 text-muted-foreground"
      aria-label="Copy command"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
    </Button>
  );
}

function RunRow({ run, selected, now, onSelect }: { run: Run; selected: boolean; now: number; onSelect: () => void }) {
  const where = [run.host, run.jobId ? `#${run.jobId}` : null].filter(Boolean).join(" ");
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected}
      className={cn(
        "w-56 shrink-0 rounded-md border px-3 py-2 text-left transition-colors",
        selected ? "border-primary/50 bg-accent" : "border-border hover:bg-muted/60",
      )}
    >
      <div className="flex items-center gap-2">
        <StatusBadge status={run.status} />
        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{duration(run.createdAt, now)}</span>
      </div>
      <div className="mt-1 truncate text-sm font-medium">{run.name}</div>
      {run.progress?.percent != null || run.status === "finished" ? (
        <div className="my-1 flex items-center gap-2">
          <Bar
            percent={run.status === "finished" ? 100 : run.progress!.percent!}
            className={run.status === "crashed" ? "bg-red-500/70" : run.status === "finished" ? "bg-muted-foreground/50" : "bg-primary"}
          />
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
            {run.status === "finished" ? "100" : run.progress!.percent!.toFixed(0)}%
            {isLive(run.status) && liveProgress(run, now)?.etaSec != null ? ` · ${hms(liveProgress(run, now)!.etaSec!)}` : ""}
          </span>
        </div>
      ) : null}
      <div className="flex items-center gap-1.5 truncate text-[11px] text-muted-foreground">
        {run.warnings.length > 0 ? <Icon name="AlertTriangle" className="size-3 shrink-0 text-amber-500" /> : null}
        <span className="truncate font-mono">{where || (run.wandb ? `${run.wandb.project}/${run.wandb.runId}` : run.id)}</span>
      </div>
    </button>
  );
}

function RunDetail({
  run,
  snapshot,
  now,
  actions,
}: {
  run: Run;
  snapshot: Snapshot;
  now: number;
  actions: ReturnType<typeof useSnapshot>;
}) {
  const navigate = useBbNavigate();
  const url = wandbLink(run, snapshot.wandbAppUrl);
  const o = run.observed;
  const node = o.slurm?.nodes.length ? o.slurm.nodes.join(" ") : (o.wandb?.host ?? null);
  return (
    <div className="space-y-5">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 truncate text-lg font-semibold">{run.name}</h1>
          <StatusBadge status={run.status} />
          <span className="text-xs text-muted-foreground">since {ago(run.statusSince, now)}</span>
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="sm" onClick={() => actions.refresh(run.id)} disabled={snapshot.checking}>
              <Icon name={snapshot.checking ? "Spinner" : "RotateCcw"} className={cn("size-3.5", snapshot.checking && "animate-spin")} />
              Check
            </Button>
            <Button variant="ghost" size="sm" onClick={() => actions.archive(run.id, !run.archived)}>
              <Icon name="Archive" className="size-3.5" />
              {run.archived ? "Unarchive" : "Archive"}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8 text-muted-foreground"
              aria-label="Remove run"
              onClick={() => {
                if (window.confirm(`Remove ${run.name} from ML Watch?`)) actions.remove(run.id);
              }}
            >
              <Icon name="Trash2" className="size-3.5" />
            </Button>
          </div>
        </div>
        {run.statusReason ? (
          <p className={cn("text-sm", run.status === "crashed" ? "text-red-700 dark:text-red-300" : "text-muted-foreground")}>
            {run.statusReason}
          </p>
        ) : null}
        {run.warnings.map((warning) => (
          <p key={warning} className="flex items-center gap-1.5 text-sm text-amber-700 dark:text-amber-300">
            <Icon name="AlertTriangle" className="size-3.5 shrink-0" />
            {warning}
          </p>
        ))}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          {url ? (
            <UrlLink href={url} className="inline-flex items-center gap-1 text-primary hover:underline">
              <Icon name="ExternalLink" className="size-3.5" />
              wandb: {run.wandb!.project}/{run.wandb!.runId}
            </UrlLink>
          ) : null}
          {run.links.map((link) => (
            <UrlLink key={link.label} href={link.url} className="inline-flex items-center gap-1 text-primary hover:underline">
              <Icon name="ExternalLink" className="size-3.5" />
              {link.label}
            </UrlLink>
          ))}
          {run.threadId ? (
            <button type="button" className="inline-flex items-center gap-1 text-primary hover:underline" onClick={() => navigate.toThread(run.threadId!)}>
              <Icon name="MessageSquare" className="size-3.5" />
              Agent thread
            </button>
          ) : null}
        </div>
      </header>

      <Section title="Run">
        <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-card p-3 sm:grid-cols-4">
          <Field label="Host">{run.host ?? "—"}</Field>
          <Field label={o.slurm ? `Slurm #${run.jobId}` : "Process"}>
            {o.slurm
              ? `${o.slurm.state.split(" ")[0]} · ${o.slurm.elapsed ?? "?"} / ${o.slurm.timeLimit ?? "?"}`
              : run.pid
                ? `pid ${run.pid} ${o.pidAlive === null ? "" : o.pidAlive ? "alive" : "gone"}`
                : "—"}
          </Field>
          <Field label="Node">{node ?? "—"}</Field>
          <Field label="Step">{o.wandb?.lastStep != null ? o.wandb.lastStep.toLocaleString() : "—"}</Field>
        </div>
        {run.command ? (
          <div className="flex items-start gap-1 rounded-lg border border-border bg-muted/40 p-2">
            <code className="min-w-0 flex-1 whitespace-pre-wrap break-all px-1 py-0.5 font-mono text-xs">{run.command}</code>
            <CopyButton text={run.command} />
          </div>
        ) : null}
        {run.logPath ? (
          <div className="space-y-0.5 text-xs">
            <div className="flex gap-2">
              <span className="w-12 shrink-0 text-muted-foreground">Log</span>
              <span className="min-w-0 break-all font-mono">{run.logPath}</span>
              {o.logAgeSec !== null ? <span className="shrink-0 text-muted-foreground">written {ago(new Date(Date.parse(o.sshCheckedAt ?? "") - o.logAgeSec * 1000).toISOString(), now)}</span> : null}
            </div>
            {o.logError ? (
              <div className="flex gap-2">
                <span className="w-12 shrink-0 text-muted-foreground">Error</span>
                <span className="min-w-0 break-all font-mono text-red-700 dark:text-red-300">{o.logError}</span>
              </div>
            ) : null}
            {o.logTail ? (
              <div className="flex gap-2">
                <span className="w-12 shrink-0 text-muted-foreground">Last</span>
                <span className="min-w-0 break-all font-mono">{o.logTail}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </Section>

      {run.progress ? (
        <Section title="Progress">
          <ProgressPanel run={run} now={now} />
        </Section>
      ) : null}

      <Section
        title="GPUs"
        aside={o.gpus.length > 0 ? `${o.gpuSource === "wandb" ? "from wandb system metrics" : "nvidia-smi"} · ${ago(o.gpusAt, now)}` : undefined}
      >
        {o.gpus.length > 0 ? (
          <GpuGrid gpus={o.gpus} />
        ) : (
          <Empty>{TERMINAL_STATUSES.has(run.status) ? "Run ended." : "No GPU data yet."}</Empty>
        )}
      </Section>

      <Section title="Metrics" aside={
          run.wandb
            ? `from wandb · step ${o.wandb?.lastStep?.toLocaleString() ?? "?"}${o.wandb && o.wandb.stepKey !== "_step" ? ` (${o.wandb.stepKey})` : ""}`
            : undefined
        }>
        <Charts run={run} />
      </Section>

      <p className="text-xs text-muted-foreground">
        Checked: wandb {ago(o.wandbCheckedAt, now)}
        {o.wandbError ? ` (${o.wandbError})` : ""} · SSH {ago(o.sshCheckedAt, now)}
        {o.sshError ? ` (${o.sshError})` : ""}
        {run.notifiedAt ? ` · Telegram: ${run.notifyResult}` : ""} · id <code>{run.id}</code>
      </p>
    </div>
  );
}

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["finished", "crashed"]);
const ORDER: Record<RunStatus, number> = { crashed: 0, fixed: 1, running: 2, preparing: 3, finished: 4 };
/** Alive and producing progress: running, or continued after a fix. */
const isLive = (status: RunStatus) => status === "running" || status === "fixed";

function RunsPage({ subPath }: { subPath: string }) {
  const actions = useSnapshot();
  const { snapshot, error } = actions;
  const navigate = useBbNavigate();
  const now = useNow();
  const [showArchived, setShowArchived] = useState(false);

  const visible = useMemo(() => {
    const list = (snapshot?.runs ?? []).filter((r) => showArchived || !r.archived);
    // Active first: crashes that need attention, then running, preparing, finished.
    return list.sort((a, b) => {
      const active = Number(TERMINAL_STATUSES.has(a.status)) - Number(TERMINAL_STATUSES.has(b.status));
      return active || ORDER[a.status] - ORDER[b.status] || b.createdAt.localeCompare(a.createdAt);
    });
  }, [snapshot, showArchived]);
  const selected = visible.find((r) => r.id === subPath) ?? snapshot?.runs.find((r) => r.id === subPath) ?? visible[0] ?? null;

  const select = (run: Run) => {
    navigate.toPluginPanel(PANEL, { subPath: run.id });
  };

  if (snapshot === null) {
    return <div className="p-5">{error ? <p className="text-sm text-destructive">{error}</p> : <Empty>Loading runs…</Empty>}</div>;
  }
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <nav aria-label="Runs" className="shrink-0 border-b border-border">
        <div className="flex items-stretch gap-1.5 overflow-x-auto p-2">
          {visible.length === 0 ? (
            <div className="p-2 text-sm text-muted-foreground">
              No runs yet. Agents register a run right after launching it with <code>bb ml-watch add</code>.
            </div>
          ) : (
            visible.map((run) => (
              <RunRow key={run.id} run={run} now={now} selected={run.id === selected?.id} onSelect={() => select(run)} />
            ))
          )}
          <label className="ml-auto flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} className="accent-primary" />
            Show archived
          </label>
        </div>
      </nav>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-6xl p-4 md:p-5">
          {error ? <p className="mb-3 text-sm text-destructive">{error}</p> : null}
          {snapshot.notice ? <p className="mb-3 text-xs text-muted-foreground">{snapshot.notice}</p> : null}
          {selected ? (
            <RunDetail
              run={selected}
              snapshot={snapshot}
              now={now}
              actions={actions}
            />
          ) : (
            <Empty>
              When an agent launches a training run, it registers it with <code>bb ml-watch add</code>. The run then appears
              here with its status, GPUs and metric charts; a crash is sent to Telegram.
            </Empty>
          )}
        </div>
      </main>
    </div>
  );
}

function HeaderActions() {
  const { snapshot, refresh } = useSnapshot();
  const now = useNow();
  if (!snapshot) return null;
  return (
    <div className="flex items-center gap-2">
      <span className="hidden text-xs text-muted-foreground sm:inline">checked {ago(snapshot.lastCycleAt, now)}</span>
      <Button variant="ghost" size="sm" onClick={() => refresh(null)} disabled={snapshot.checking}>
        <Icon name={snapshot.checking ? "Spinner" : "RotateCcw"} className={cn("size-3.5", snapshot.checking && "animate-spin")} />
        Check all
      </Button>
    </div>
  );
}

/** Sidebar row: live count of running runs, and crashes in red. */
function SidebarCount() {
  const { snapshot } = useSnapshot();
  if (!snapshot) return null;
  const live = snapshot.runs.filter((r) => !r.archived && (isLive(r.status) || r.status === "preparing")).length;
  const crashed = snapshot.runs.filter((r) => !r.archived && r.status === "crashed").length;
  if (live === 0 && crashed === 0) return null;
  return (
    <span className="flex items-center gap-1.5 text-[11px] tabular-nums">
      {live > 0 ? <span className="text-muted-foreground">{live}</span> : null}
      {crashed > 0 ? <span className="font-medium text-red-600 dark:text-red-400">✗{crashed}</span> : null}
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "runs",
    title: "ML runs",
    icon: "ChartColumn",
    path: PANEL,
    component: RunsPage,
    headerContent: HeaderActions,
    experimental_sidebarAccessory: SidebarCount,
  });
});
