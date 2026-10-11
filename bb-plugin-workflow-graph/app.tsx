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
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginNavPanelProps,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract, WorkflowSummary } from "./server";
import {
  cn,
  EmptyState,
  errorText,
  formatWhen,
  Progress,
  ViewButton as Button,
  WorkflowView,
  type WorkflowClient,
} from "./src/view/index";
import { Icon } from "@/components/ui/icon";

const CHANGED = "workflow-changed";
const PAGE_PATH = "workflows";
const WORKFLOW_ID = /^wf-[a-z0-9]{6}$/;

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

/** A client for WorkflowView over this plugin's RPC, and a revision that
 * changes with every workflow write. */
function useWorkflowClient(): { client: WorkflowClient; revision: number } {
  const rpc = useRpc<typeof rpcContract>();
  const [revision, setRevision] = useState(0);
  useChanged(() => setRevision((value) => value + 1));
  const client = useMemo<WorkflowClient>(
    () => ({
      get: (workflowId) => rpc.call("get", { workflowId }),
      setStatus: (input) => rpc.call("setStatus", input),
    }),
    [rpc],
  );
  return { client, revision };
}

/** Re-renders every 30 s so relative times stay true. */
function useClock() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((tick) => tick + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
}

// --- Workflow tab -----------------------------------------------------------

function ThreadWorkflows({ threadId }: PluginThreadPanelProps) {
  const nav = useBbNavigate();
  const workflowClient = useWorkflowClient();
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
          {...workflowClient}
          key={current.id}
          workflowId={current.id}
          currentThreadId={threadId}
          actions={
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground"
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
  const workflowClient = useWorkflowClient();
  const rpc = useRpc<typeof rpcContract>();
  const { workflows, error } = useWorkflowList(null);
  const [query, setQuery] = useState("");
  const [showFinished, setShowFinished] = useState(false);
  useClock();
  const workflowId = subPath.split("/")[0] ?? "";

  if (WORKFLOW_ID.test(workflowId)) {
    return (
      <div className="h-full min-h-0">
        <WorkflowView
          {...workflowClient}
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
                className="text-muted-foreground"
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
