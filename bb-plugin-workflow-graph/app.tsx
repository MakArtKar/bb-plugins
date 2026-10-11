// bb-plugin-workflow-graph — workflow UI.
//
// - Workflow tab (thread right panel): the workflows the thread sees, linked
//   to it directly or through its tasks, with a switcher when there are
//   several.
// - Workflows page (sidebar): every workflow, and one workflow full size.
//
// A workflow draws as a top-to-bottom graph. A click on a step highlights the
// chain it belongs to (everything before and after it) and opens its details;
// a second click clears the selection. server.ts publishes "workflow-changed"
// after every write, so both views follow the agents' commands live.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  Markdown,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginNavPanelProps,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { NodeStatus, rpcContract, TaskInfo, ThreadInfo, Workflow, WorkflowNode, WorkflowSummary } from "./server";
import { layoutDag, widestLayer } from "./src/layout";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const CHANGED = "workflow-changed";
const PAGE_PATH = "workflows";
const PAD = 12;
const GAP = 14;
const LAYER_GAP = 30;
const NODE_H = 64;
const MIN_W = 128;
const MAX_W = 200;

type Visual = NodeStatus | "ready";

const STATUS: Record<Visual, { label: string; box: string; glyph: string }> = {
  todo: { label: "To do", box: "border-border bg-card", glyph: "text-muted-foreground" },
  ready: { label: "Ready", box: "border-sky-500/70 bg-sky-500/5", glyph: "text-sky-600 dark:text-sky-400" },
  in_progress: { label: "In progress", box: "border-sky-500 bg-sky-500/10", glyph: "text-sky-600 dark:text-sky-400" },
  waiting: { label: "Waiting", box: "border-amber-500 bg-amber-500/10", glyph: "text-amber-600 dark:text-amber-400" },
  done: { label: "Done", box: "border-emerald-500/60 bg-emerald-500/10", glyph: "text-emerald-600 dark:text-emerald-400" },
  skipped: { label: "Skipped", box: "border-dashed border-border bg-transparent opacity-70", glyph: "text-muted-foreground" },
  failed: { label: "Failed", box: "border-red-500 bg-red-500/10", glyph: "text-red-600 dark:text-red-400" },
};
const LEGEND: Visual[] = ["ready", "in_progress", "waiting", "done", "failed"];
const CLOSED = new Set<NodeStatus>(["done", "skipped"]);

interface Detail {
  workflow: Workflow;
  threads: Map<string, string>;
  tasks: TaskInfo[];
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function visualOf(node: WorkflowNode, byId: Map<string, WorkflowNode>): Visual {
  if (node.status !== "todo") return node.status;
  const ready = node.deps.every((dep) => CLOSED.has(byId.get(dep)?.status ?? "todo"));
  return ready ? "ready" : "todo";
}

function formatWhen(iso: string, withRelative = true): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const absolute = date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  if (!withRelative) return absolute;
  const minutes = Math.round((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return absolute;
}

const threadLabel = (threads: Map<string, string>, id: string, current: string | null) =>
  id === current ? "this thread" : (threads.get(id) ?? id);

/** Small status glyphs drawn inline so they never depend on an icon set. */
function StatusGlyph({ visual, className }: { visual: Visual; className?: string }) {
  const common = { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  const color = cn("shrink-0", STATUS[visual].glyph, className);
  switch (visual) {
    case "done":
      return (
        <svg {...common} className={color} aria-hidden>
          <circle cx="8" cy="8" r="6.5" />
          <path d="M5 8.2l2 2 4-4.4" />
        </svg>
      );
    case "waiting":
      return (
        <svg {...common} className={color} aria-hidden>
          <circle cx="8" cy="8" r="6.5" />
          <path d="M8 4.5V8l2.3 1.6" />
        </svg>
      );
    case "in_progress":
      return (
        <svg {...common} className={color} aria-hidden>
          <circle cx="8" cy="8" r="6.5" />
          <path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "failed":
      return (
        <svg {...common} className={color} aria-hidden>
          <circle cx="8" cy="8" r="6.5" />
          <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" />
        </svg>
      );
    case "skipped":
      return (
        <svg {...common} className={color} aria-hidden>
          <circle cx="8" cy="8" r="6.5" strokeDasharray="2.5 2" />
          <path d="M5 8h6" />
        </svg>
      );
    case "ready":
      return (
        <svg {...common} className={color} aria-hidden>
          <circle cx="8" cy="8" r="6.5" />
          <path d="M6.8 5.4L9.6 8l-2.8 2.6" />
        </svg>
      );
    default:
      return (
        <svg {...common} className={color} aria-hidden>
          <circle cx="8" cy="8" r="6.5" strokeDasharray="2.5 2" />
        </svg>
      );
  }
}

// --- data -------------------------------------------------------------------

function useChanged(handler: (workflowId: string | null) => void) {
  useRealtime(CHANGED, (payload) => {
    const id = typeof payload === "object" && payload !== null ? (payload as { workflowId?: unknown }).workflowId : null;
    handler(typeof id === "string" ? id : null);
  });
}

function useWorkflowList(threadId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [workflows, setWorkflows] = useState<WorkflowSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    rpc.call("list", { threadId }).then(
      (result) => {
        setWorkflows(result.workflows);
        setError(null);
      },
      (cause) => setError(errorText(cause)),
    );
  }, [rpc, threadId]);
  useEffect(() => refetch(), [refetch]);
  useChanged(() => refetch());
  return { workflows, error };
}

function useWorkflowDetail(workflowId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [detail, setDetail] = useState<Detail | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    rpc.call("get", { workflowId }).then(
      (result) => {
        setDetail(
          result.workflow
            ? { workflow: result.workflow, threads: new Map(result.threads.map((thread: ThreadInfo) => [thread.id, thread.title])), tasks: result.tasks }
            : null,
        );
        setError(null);
      },
      (cause) => setError(errorText(cause)),
    );
  }, [rpc, workflowId]);
  useEffect(() => {
    setDetail(undefined);
    refetch();
  }, [refetch]);
  useChanged((changed) => (changed === null || changed === workflowId) && refetch());
  return { rpc, detail, error, setError };
}

/** Re-renders every 30 s so relative times stay true. */
function useClock() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((tick) => tick + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
}

function useWidth() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(element);
    setWidth(Math.floor(element.getBoundingClientRect().width));
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

// --- graph ------------------------------------------------------------------

/** Ancestors and descendants of `id`. */
function chainOf(workflow: Workflow, id: string): { before: Set<string>; after: Set<string> } {
  const deps = new Map(workflow.nodes.map((node) => [node.id, node.deps]));
  const children = new Map<string, string[]>();
  for (const node of workflow.nodes) for (const dep of node.deps) children.set(dep, [...(children.get(dep) ?? []), node.id]);
  const walk = (start: string, next: (key: string) => readonly string[]) => {
    const seen = new Set<string>();
    const stack = [...next(start)];
    while (stack.length) {
      const key = stack.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      stack.push(...next(key));
    }
    return seen;
  };
  return { before: walk(id, (key) => deps.get(key) ?? []), after: walk(id, (key) => children.get(key) ?? []) };
}

function Graph({
  detail,
  currentThreadId,
  selected,
  onSelect,
}: {
  detail: Detail;
  currentThreadId: string | null;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const { workflow, threads } = detail;
  const { ref, width } = useWidth();
  const byId = useMemo(() => new Map(workflow.nodes.map((node) => [node.id, node])), [workflow]);
  const input = useMemo(() => workflow.nodes.map((node) => ({ id: node.id, deps: node.deps })), [workflow]);
  const perLayer = useMemo(() => widestLayer(input), [input]);
  const nodeWidth = Math.max(MIN_W, Math.min(MAX_W, Math.floor((width - 2 * PAD - (perLayer - 1) * GAP) / Math.max(1, perLayer))));
  const layout = useMemo(() => layoutDag(input, { nodeWidth, gap: GAP }), [input, nodeWidth]);
  const chain = useMemo(() => (selected && byId.has(selected) ? chainOf(workflow, selected) : null), [workflow, selected, byId]);

  const top = (layer: number) => PAD + layer * (NODE_H + LAYER_GAP);
  const svgWidth = layout.width + 2 * PAD;
  const svgHeight = top(layout.layers) - LAYER_GAP + PAD;
  // Center the drawing when it is narrower than the panel.
  const offset = Math.max(0, (width - svgWidth) / 2);
  const xOf = new Map(layout.nodes.map((node) => [node.id, PAD + node.x]));
  const layerOf = new Map(layout.nodes.map((node) => [node.id, node.layer]));

  const inChain = (id: string) => !chain || id === selected || chain.before.has(id) || chain.after.has(id);
  const edgeOn = (from: string, to: string) =>
    chain !== null &&
    (((to === selected || chain.before.has(to)) && chain.before.has(from)) ||
      ((from === selected || chain.after.has(from)) && chain.after.has(to)));

  return (
    <div ref={ref} className="min-h-0 flex-1 overflow-auto" onClick={() => onSelect(null)}>
      <div className="relative" style={{ width: svgWidth, height: svgHeight, marginLeft: offset }}>
        <svg width={svgWidth} height={svgHeight} className="absolute inset-0" aria-hidden>
          {layout.edges.map((edge) => {
            const points: [number, number][] = [[xOf.get(edge.from)!, top(layerOf.get(edge.from)!) + NODE_H]];
            for (const via of edge.via) points.push([PAD + via.x, top(via.layer)], [PAD + via.x, top(via.layer) + NODE_H]);
            const end: [number, number] = [xOf.get(edge.to)!, top(layerOf.get(edge.to)!) - 2];
            points.push(end);
            let d = `M${points[0]![0]},${points[0]![1]}`;
            for (let i = 1; i < points.length; i++) {
              const [x0, y0] = points[i - 1]!;
              const [x1, y1] = points[i]!;
              // Even segments cross a layer of virtual points: draw them straight.
              if (i % 2 === 0 && i < points.length - 1) d += ` L${x1},${y1}`;
              else {
                const bend = (y1 - y0) / 2;
                d += ` C${x0},${y0 + bend} ${x1},${y1 - bend} ${x1},${y1}`;
              }
            }
            const on = edgeOn(edge.from, edge.to);
            const closed = CLOSED.has(byId.get(edge.from)!.status);
            const tone = on ? "text-foreground" : closed ? "text-emerald-500/60" : "text-muted-foreground/45";
            return (
              <g key={`${edge.from}->${edge.to}`} className={cn(tone, chain && !on && "opacity-30")}>
                <path d={d} fill="none" stroke="currentColor" strokeWidth={on ? 2 : 1.4} />
                <path d={`M${end[0] - 4},${end[1] - 6} L${end[0] + 4},${end[1] - 6} L${end[0]},${end[1]} Z`} fill="currentColor" />
              </g>
            );
          })}
        </svg>
        {layout.nodes.map((placed) => {
          const node = byId.get(placed.id)!;
          const visual = visualOf(node, byId);
          const isSelected = node.id === selected;
          const active = node.status === "in_progress" || node.status === "waiting";
          const meta = [
            node.owner === "user" ? "you" : null,
            active && node.threadId ? threadLabel(threads, node.threadId, currentThreadId) : null,
            node.due && !CLOSED.has(node.status) ? `due ${node.due}` : null,
          ].filter(Boolean);
          return (
            <button
              key={node.id}
              type="button"
              title={node.title}
              onClick={(event) => {
                event.stopPropagation();
                onSelect(isSelected ? null : node.id);
              }}
              className={cn(
                "absolute flex flex-col justify-center gap-0.5 rounded-lg border px-2 py-1.5 text-left transition-[opacity,box-shadow] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                STATUS[visual].box,
                isSelected && "ring-2 ring-foreground/70",
                !inChain(node.id) && "opacity-40",
              )}
              style={{ left: PAD + placed.x - nodeWidth / 2, top: top(placed.layer), width: nodeWidth, height: NODE_H }}
            >
              <span className="flex min-w-0 items-start gap-1.5">
                <StatusGlyph visual={visual} className="mt-px" />
                <span
                  className={cn(
                    "line-clamp-2 min-w-0 text-xs font-medium leading-snug text-foreground",
                    node.status === "skipped" && "line-through",
                    node.status === "done" && "text-muted-foreground",
                  )}
                >
                  {node.title}
                </span>
              </span>
              {meta.length ? <span className="truncate pl-5 text-[10.5px] leading-tight text-muted-foreground">{meta.join(" · ")}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// --- step details -----------------------------------------------------------

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function Chip({ children, onClick, title }: { children: ReactNode; onClick?: () => void; title?: string }) {
  const className = "inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs";
  return onClick ? (
    <button type="button" title={title} onClick={onClick} className={cn(className, "hover:bg-state-hover")}>
      {children}
    </button>
  ) : (
    <span title={title} className={className}>
      {children}
    </span>
  );
}

function StepChips({ ids, byId, onSelect }: { ids: string[]; byId: Map<string, WorkflowNode>; onSelect: (id: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1">
      {ids.map((id) => {
        const node = byId.get(id);
        if (!node) return null;
        return (
          <Chip key={id} onClick={() => onSelect(id)}>
            <StatusGlyph visual={visualOf(node, byId)} />
            <span className="truncate">{node.title}</span>
          </Chip>
        );
      })}
    </div>
  );
}

function StepDetails({
  detail,
  node,
  currentThreadId,
  onSelect,
  act,
  busy,
}: {
  detail: Detail;
  node: WorkflowNode;
  currentThreadId: string | null;
  onSelect: (id: string | null) => void;
  act: (status: "done" | "todo" | "in_progress" | "skipped") => void;
  busy: boolean;
}) {
  const nav = useBbNavigate();
  const { workflow, threads } = detail;
  const byId = new Map(workflow.nodes.map((candidate) => [candidate.id, candidate]));
  const visual = visualOf(node, byId);
  const after = workflow.nodes.filter((candidate) => candidate.deps.includes(node.id)).map((candidate) => candidate.id);
  const open = !CLOSED.has(node.status);
  const links = node.links.map((link) => `- [${link.label.replace(/[[\]]/g, "")}](${link.url})`).join("\n");
  const activity = workflow.history.filter((entry) => entry.nodeId === node.id).slice(-8).reverse();
  const who = (by: string, threadId: string | null) => (threadId ? threadLabel(threads, threadId, currentThreadId) : by);
  return (
    <div className="space-y-3 px-4 py-3 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h2 className="text-sm font-semibold leading-snug">{node.title}</h2>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className={cn("inline-flex items-center gap-1 font-medium", STATUS[visual].glyph)}>
              <StatusGlyph visual={visual} />
              {STATUS[visual].label}
            </span>
            <span>{node.owner === "user" ? "Done by you" : "Done by an agent"}</span>
            {node.due ? <span>Due {node.due}</span> : null}
            <span className="font-mono">{node.id}</span>
          </div>
        </div>
        <Button variant="ghost" size="icon" className="size-7 shrink-0 text-muted-foreground" aria-label="Close details" onClick={() => onSelect(null)}>
          <Icon name="X" className="size-4" />
        </Button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {open ? (
          <Button size="sm" disabled={busy} onClick={() => act("done")}>
            Mark done
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act("todo")}>
            Reopen
          </Button>
        )}
        {node.status === "todo" ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act("in_progress")}>
            Start
          </Button>
        ) : null}
        {node.status === "failed" || node.status === "in_progress" || node.status === "waiting" ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act("todo")}>
            Reopen
          </Button>
        ) : null}
        {open ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("skipped")}>
            Skip
          </Button>
        ) : null}
      </div>

      {node.threadId && node.status !== "todo" ? (
        <div className="text-xs text-muted-foreground">
          {node.status === "done" ? "Done in " : "Taken by "}
          {node.threadId === currentThreadId ? (
            "this thread"
          ) : (
            <button type="button" className="font-medium text-foreground underline-offset-2 hover:underline" onClick={() => nav.toThread(node.threadId!)}>
              {threads.get(node.threadId) ?? node.threadId}
            </button>
          )}
        </div>
      ) : null}

      {node.status === "waiting" && node.waitingFor ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs">
          <span className="text-muted-foreground">Waiting for: </span>
          {node.waitingFor}
        </div>
      ) : null}

      {node.description ? <Markdown content={node.description} className="text-sm" /> : null}

      {node.deps.length ? (
        <Section title="After">
          <StepChips ids={node.deps} byId={byId} onSelect={onSelect} />
        </Section>
      ) : null}
      {after.length ? (
        <Section title="Before">
          <StepChips ids={after} byId={byId} onSelect={onSelect} />
        </Section>
      ) : null}

      {links ? (
        <Section title="Results">
          <Markdown content={links} className="text-sm" />
        </Section>
      ) : null}

      {node.notes.length ? (
        <Section title="Notes">
          <ul className="space-y-2">
            {[...node.notes].reverse().map((note, index) => (
              <li key={`${note.at}-${index}`} className="space-y-0.5">
                <div className="text-[11px] text-muted-foreground">
                  {formatWhen(note.at, false)} · {who(note.by, note.threadId)}
                </div>
                <Markdown content={note.text} className="text-sm" />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {activity.length ? (
        <Section title="Activity">
          <ul className="space-y-0.5 text-xs text-muted-foreground">
            {activity.map((entry, index) => (
              <li key={`${entry.at}-${index}`} className="truncate" title={entry.text}>
                {formatWhen(entry.at, false)} · {who(entry.by, entry.threadId)}: {entry.text}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  );
}

// --- one workflow -----------------------------------------------------------

function Progress({ closed, total }: { closed: number; total: number }) {
  return (
    <div className="h-1 overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full bg-emerald-500 transition-[width]" style={{ width: `${total ? (100 * closed) / total : 0}%` }} />
    </div>
  );
}

function Anchors({ detail, currentThreadId }: { detail: Detail; currentThreadId: string | null }) {
  const nav = useBbNavigate();
  const { workflow, threads, tasks } = detail;
  if (!workflow.threads.length && !tasks.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {tasks.map((task) => (
        <Chip key={task.id} title={task.title ?? undefined}>
          <span className="font-mono">{task.key}</span>
          {task.title ? <span className="max-w-48 truncate text-muted-foreground">{task.title}</span> : null}
          {task.status === "deleted" ? <span className="text-destructive">deleted</span> : null}
        </Chip>
      ))}
      {workflow.threads.map((id) =>
        id === currentThreadId ? (
          <Chip key={id}>this thread</Chip>
        ) : (
          <Chip key={id} onClick={() => nav.toThread(id)} title="Open thread">
            <span className="max-w-56 truncate">{threads.get(id) ?? id}</span>
          </Chip>
        ),
      )}
    </div>
  );
}

function WorkflowView({
  workflowId,
  currentThreadId,
  wide,
  actions,
}: {
  workflowId: string;
  currentThreadId: string | null;
  /** Page layout: step details beside the graph instead of below it. */
  wide?: boolean;
  actions?: ReactNode;
}) {
  const { rpc, detail, error, setError } = useWorkflowDetail(workflowId);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => setSelected(null), [workflowId]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setSelected(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (detail === undefined) return <EmptyState>{error ?? "Loading workflow…"}</EmptyState>;
  if (detail === null) return <EmptyState>This workflow was deleted.</EmptyState>;

  const { workflow } = detail;
  const node = selected ? (workflow.nodes.find((candidate) => candidate.id === selected) ?? null) : null;
  const closed = workflow.nodes.filter((candidate) => CLOSED.has(candidate.status)).length;

  const act = async (status: "done" | "todo" | "in_progress" | "skipped") => {
    if (!node) return;
    setBusy(true);
    setNotice(null);
    try {
      const { unblocked } = await rpc.call("setStatus", { workflowId, nodeId: node.id, status });
      if (unblocked.length) {
        setNotice(`Now ready: ${unblocked.map((id: string) => workflow.nodes.find((candidate) => candidate.id === id)?.title ?? id).join(", ")}.`);
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const details = node ? (
    <StepDetails detail={detail} node={node} currentThreadId={currentThreadId} onSelect={setSelected} act={act} busy={busy} />
  ) : (
    <p className="px-4 py-3 text-xs text-muted-foreground">Click a step to see what it involves and highlight its chain.</p>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="space-y-1.5 border-b border-border px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <h1 className="min-w-0 truncate text-sm font-semibold" title={workflow.title}>
            {workflow.title}
          </h1>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-xs tabular-nums text-muted-foreground">
              {closed}/{workflow.nodes.length} done
            </span>
            {actions}
          </div>
        </div>
        <Progress closed={closed} total={workflow.nodes.length} />
        {workflow.goal ? <p className="line-clamp-2 text-xs text-muted-foreground">{workflow.goal}</p> : null}
        <Anchors detail={detail} currentThreadId={currentThreadId} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
          {LEGEND.map((visual) => (
            <span key={visual} className="inline-flex items-center gap-1">
              <StatusGlyph visual={visual} />
              {STATUS[visual].label}
            </span>
          ))}
          <span className="ml-auto font-mono">{workflow.id}</span>
        </div>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {notice ? <p className="text-xs text-muted-foreground">{notice}</p> : null}
      </header>
      {wide ? (
        <div className="flex min-h-0 flex-1">
          <Graph detail={detail} currentThreadId={currentThreadId} selected={node?.id ?? null} onSelect={setSelected} />
          {node ? <aside className="w-[380px] shrink-0 overflow-y-auto border-l border-border">{details}</aside> : null}
        </div>
      ) : (
        <>
          <Graph detail={detail} currentThreadId={currentThreadId} selected={node?.id ?? null} onSelect={setSelected} />
          <section className="max-h-[50%] shrink-0 overflow-y-auto border-t border-border" aria-live="polite">
            {details}
          </section>
        </>
      )}
    </div>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="p-4">
      <div role="status" className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
        {children}
      </div>
    </div>
  );
}

// --- Workflow tab -----------------------------------------------------------

function ThreadWorkflows({ threadId }: PluginThreadPanelProps) {
  const nav = useBbNavigate();
  const { workflows, error } = useWorkflowList(threadId);
  const [selected, setSelected] = useState<string | null>(null);
  useClock();

  if (workflows === null) return <EmptyState>{error ?? "Loading workflows…"}</EmptyState>;
  if (workflows.length === 0) {
    return (
      <EmptyState>
        No workflow is linked to this thread or its tasks. Ask the agent to plan the work as a workflow, e.g. “Plan this as a workflow”.
      </EmptyState>
    );
  }
  const current = workflows.find((workflow) => workflow.id === selected) ?? workflows[0]!;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {workflows.length > 1 ? (
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-3 py-2" aria-label="Workflows">
          {workflows.map((workflow) => (
            <button
              key={workflow.id}
              type="button"
              onClick={() => setSelected(workflow.id)}
              className={cn(
                "flex max-w-56 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs hover:bg-state-hover",
                workflow.id === current.id && "bg-state-active text-foreground",
              )}
              title={workflow.via.filter((via) => via !== "thread").length ? `Through task ${workflow.via.filter((via) => via !== "thread").join(", ")}` : undefined}
            >
              <span className="truncate">{workflow.title}</span>
              <span className="tabular-nums text-muted-foreground">
                {workflow.counts.closed}/{workflow.counts.total}
              </span>
            </button>
          ))}
        </nav>
      ) : null}
      <div className="min-h-0 flex-1">
        <WorkflowView
          key={current.id}
          workflowId={current.id}
          currentThreadId={threadId}
          actions={
            <Button
              variant="ghost"
              size="icon"
              className="size-7 text-muted-foreground"
              aria-label="Open on the Workflows page"
              onClick={() => nav.toPluginPanel(PAGE_PATH, { subPath: current.id })}
            >
              <Icon name="Maximize2" fallback="ExternalLink" className="size-4" />
            </Button>
          }
        />
      </div>
    </div>
  );
}

// --- Workflows page ---------------------------------------------------------

function WorkflowRow({ summary, onOpen }: { summary: WorkflowSummary; onOpen: () => void }) {
  const c = summary.counts;
  const extra = [
    c.inProgress ? `${c.inProgress} in progress` : null,
    c.waiting ? `${c.waiting} waiting` : null,
    c.failed ? `${c.failed} failed` : null,
    c.ready ? `${c.ready} ready` : null,
  ].filter(Boolean);
  return (
    <li>
      <button type="button" onClick={onOpen} className="w-full space-y-1.5 px-4 py-3 text-left hover:bg-state-hover">
        <div className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate text-sm font-medium">{summary.title}</span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {c.closed}/{c.total} done
          </span>
        </div>
        <Progress closed={c.closed} total={c.total} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {extra.length ? <span>{extra.join(" · ")}</span> : null}
          {summary.tasks.map((task) => (
            <span key={task.id} className="font-mono" title={task.title ?? undefined}>
              {task.key}
            </span>
          ))}
          {summary.threads.slice(0, 3).map((thread) => (
            <span key={thread.id} className="max-w-56 truncate">
              {thread.title}
            </span>
          ))}
          {summary.threads.length > 3 ? <span>+{summary.threads.length - 3} threads</span> : null}
          <span className="ml-auto">{formatWhen(summary.updatedAt)}</span>
        </div>
      </button>
    </li>
  );
}

function WorkflowsPage({ subPath }: PluginNavPanelProps) {
  const nav = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const { workflows, error } = useWorkflowList(null);
  const [query, setQuery] = useState("");
  const [showFinished, setShowFinished] = useState(false);
  useClock();
  const workflowId = subPath.split("/")[0] ?? "";

  if (/^wf-[a-z0-9]{6}$/.test(workflowId)) {
    return (
      <div className="h-full min-h-0">
        <WorkflowView
          workflowId={workflowId}
          currentThreadId={null}
          wide
          actions={
            <>
              <Button variant="ghost" size="sm" onClick={() => nav.toPluginPanel(PAGE_PATH, { subPath: "" })}>
                All workflows
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-muted-foreground"
                aria-label="Delete workflow"
                onClick={() => {
                  if (!window.confirm("Delete this workflow? Its steps and history are lost.")) return;
                  rpc.call("remove", { workflowId }).then(() => nav.toPluginPanel(PAGE_PATH, { subPath: "", replace: true }));
                }}
              >
                <Icon name="Trash2" className="size-4" />
              </Button>
            </>
          }
        />
      </div>
    );
  }

  const needle = query.trim().toLowerCase();
  const visible = (workflows ?? []).filter((summary) => {
    if (!showFinished && summary.counts.total > 0 && summary.counts.closed === summary.counts.total) return false;
    if (!needle) return true;
    const haystack = [summary.title, summary.goal, ...summary.tasks.map((task) => `${task.key} ${task.title ?? ""}`), ...summary.threads.map((thread) => thread.title)];
    return haystack.some((text) => text.toLowerCase().includes(needle));
  });
  const finished = (workflows ?? []).filter((summary) => summary.counts.total > 0 && summary.counts.closed === summary.counts.total).length;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl space-y-4 px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search workflows, tasks, threads"
            aria-label="Search workflows"
            className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          {finished ? (
            <Button variant="ghost" size="sm" aria-pressed={showFinished} onClick={() => setShowFinished((value) => !value)}>
              {showFinished ? "Hide" : "Show"} finished ({finished})
            </Button>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {workflows === null ? (
          <EmptyState>Loading workflows…</EmptyState>
        ) : visible.length === 0 ? (
          <EmptyState>
            {workflows.length === 0
              ? "No workflows yet. Ask an agent in any thread to plan the work as a workflow."
              : "No workflows match."}
          </EmptyState>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {visible.map((summary) => (
              <WorkflowRow key={summary.id} summary={summary} onOpen={() => nav.toPluginPanel(PAGE_PATH, { subPath: summary.id })} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "workflows",
    title: "Workflows",
    icon: "Workflow",
    path: PAGE_PATH,
    component: WorkflowsPage,
  });
  app.slots.threadPanelAction({
    // server.ts inserts a tab for this action next to Thread Info and Diff
    // when a thread first sees a workflow.
    id: "workflow",
    title: "Workflow",
    icon: "Workflow",
    layout: "flush",
    component: ThreadWorkflows,
  });
});
