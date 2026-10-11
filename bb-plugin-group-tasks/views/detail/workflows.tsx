import { useCallback, useEffect, useMemo, useState } from "react";
import { UrlLink, useSdk } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { Icon } from "@/components/ui/icon";
// Bundled from the sibling workflow-graph plugin (a file: devDependency that
// lists the view in bb.pluginTailwindContent, so its classes reach app.css).
import {
  WorkflowView,
  type WorkflowClient,
  type WorkflowDetailData,
} from "workflow-graph-view";

// Workflows (plans as graphs of steps) come from the optional workflow-graph
// plugin. The section asks it for the task's workflows and hides itself when
// the plugin is missing, disabled, or fails. On the task page a workflow opens
// in the panel beside the task, drawn with workflow-graph's own view.
export const WORKFLOW_PLUGIN_ID = "workflow-graph";
const WORKFLOWS_PAGE = `/plugins/${WORKFLOW_PLUGIN_ID}/workflows`;
// workflow-graph's realtime channel is its own, so the list polls instead.
const REFRESH_MS = 15_000;
// How often the open workflow refetches, for the same reason.
const PANEL_REFRESH_MS = 5_000;

export const workflowHref = (workflowId: string) =>
  `${WORKFLOWS_PAGE}/${encodeURIComponent(workflowId)}`;

const workflowSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  counts: z.object({
    total: z.number(),
    closed: z.number(),
    inProgress: z.number(),
    waiting: z.number(),
    failed: z.number(),
  }),
});
const listForTaskOutput = z.object({
  workflows: z.array(workflowSummarySchema),
});

export type TaskWorkflow = z.infer<typeof workflowSummarySchema>;

// workflow-graph validates its own output; this only checks the shape.
const detailOutput = z.custom<WorkflowDetailData>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "workflow" in value &&
    Array.isArray((value as { threads?: unknown }).threads) &&
    Array.isArray((value as { tasks?: unknown }).tasks),
);
const setStatusOutput = z.object({ unblocked: z.array(z.string()) });

/** WorkflowView's data over workflow-graph's RPC, refetched on a timer. */
function useWorkflowClient(): { client: WorkflowClient; revision: number } {
  const sdk = useSdk();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(
      () => setRevision((value) => value + 1),
      PANEL_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, []);
  const client = useMemo<WorkflowClient>(
    () => ({
      get: (workflowId) =>
        sdk.plugins.callRpc({
          pluginId: WORKFLOW_PLUGIN_ID,
          method: "get",
          input: { workflowId },
          outputSchema: detailOutput,
        }),
      setStatus: (input) =>
        sdk.plugins.callRpc({
          pluginId: WORKFLOW_PLUGIN_ID,
          method: "setStatus",
          input,
          outputSchema: setStatusOutput,
        }),
    }),
    [sdk],
  );
  return { client, revision };
}

/** The task's workflows; null while loading or when workflow-graph is
 * unavailable. */
export function useTaskWorkflows(taskId: string): TaskWorkflow[] | null {
  const sdk = useSdk();
  const [workflows, setWorkflows] = useState<{
    taskId: string;
    list: TaskWorkflow[] | null;
  }>();

  const load = useCallback(async () => {
    let list: TaskWorkflow[] | null;
    try {
      list = (
        await sdk.plugins.callRpc({
          pluginId: WORKFLOW_PLUGIN_ID,
          method: "listForTask",
          input: { taskId },
          outputSchema: listForTaskOutput,
        })
      ).workflows;
    } catch {
      list = null;
    }
    setWorkflows({ taskId, list });
  }, [sdk, taskId]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [load]);

  return workflows?.taskId === taskId ? workflows.list : null;
}

const CARD_CLASS =
  "mb-2 block w-full space-y-1.5 rounded-md border border-border bg-card px-3 py-2 text-left shadow-2xs hover:border-input";

function WorkflowCard({
  workflow,
  onOpen,
}: {
  workflow: TaskWorkflow;
  onOpen?: (workflow: TaskWorkflow) => void;
}) {
  const { counts } = workflow;
  const percent = counts.total ? (100 * counts.closed) / counts.total : 0;
  const extra = [
    counts.inProgress ? `${counts.inProgress} in progress` : null,
    counts.waiting ? `${counts.waiting} waiting` : null,
    counts.failed ? `${counts.failed} failed` : null,
  ].filter(Boolean);
  const body = (
    <>
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-sm font-medium">
          {workflow.title}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {counts.closed}/{counts.total} done
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={counts.total}
        aria-valuenow={counts.closed}
        className="h-1 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-emerald-500 transition-[width]"
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span className="font-mono">{workflow.id}</span>
        {extra.length ? <span>{extra.join(" · ")}</span> : null}
      </div>
    </>
  );
  const label = `Open workflow ${workflow.title}`;
  return onOpen ? (
    <button
      type="button"
      aria-label={label}
      className={CARD_CLASS}
      onClick={() => onOpen(workflow)}
    >
      {body}
    </button>
  ) : (
    <UrlLink href={workflowHref(workflow.id)} aria-label={label} className={CARD_CLASS}>
      {body}
    </UrlLink>
  );
}

export function WorkflowsSection({
  taskId,
  onOpen,
}: {
  taskId: string;
  /** Opens a workflow beside the task; without it, cards link to the
   * Workflows page. */
  onOpen?: (workflow: TaskWorkflow) => void;
}) {
  const workflows = useTaskWorkflows(taskId);
  if (!workflows?.length) return null;
  return (
    <section className="mt-6">
      <div className="mb-2 pt-1.5 text-xs font-semibold text-muted-foreground">
        Workflows
      </div>
      {workflows.map((workflow) => (
        <WorkflowCard key={workflow.id} workflow={workflow} onOpen={onOpen} />
      ))}
    </section>
  );
}

export function OpenWorkflowPageLink({ workflowId }: { workflowId: string }) {
  return (
    <UrlLink
      href={workflowHref(workflowId)}
      aria-label="Open workflow as a page"
      title="Open as a page"
      className="shrink-0 rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
    >
      <Icon name="ArrowUpRight" className="size-3.5" />
    </UrlLink>
  );
}

/** One workflow in a side-panel tab, drawn by workflow-graph's view. */
export function TaskWorkflowTab({ workflowId }: { workflowId: string }) {
  const { client, revision } = useWorkflowClient();
  return (
    <div className="min-h-0 flex-1">
      <WorkflowView
        key={workflowId}
        client={client}
        revision={revision}
        workflowId={workflowId}
        currentThreadId={null}
      />
    </div>
  );
}

const listForThreadOutput = z.object({
  workflows: z.array(workflowSummarySchema),
});

/**
 * workflow-graph's Workflow panel for a thread: the workflows linked to it
 * or to its tasks, with a switcher when there are several.
 */
export function ThreadWorkflowsTab({ threadId }: { threadId: string }) {
  const sdk = useSdk();
  const { client, revision } = useWorkflowClient();
  const [list, setList] = useState<{
    workflows: TaskWorkflow[] | null;
    error: string | null;
  }>({ workflows: null, error: null });
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    sdk.plugins
      .callRpc({
        pluginId: WORKFLOW_PLUGIN_ID,
        method: "list",
        input: { threadId },
        outputSchema: listForThreadOutput,
      })
      .then(
        (result) => !cancelled && setList({ workflows: result.workflows, error: null }),
        (error: unknown) =>
          !cancelled &&
          setList((previous) => ({
            ...previous,
            error: error instanceof Error ? error.message : String(error),
          })),
      );
    return () => {
      cancelled = true;
    };
  }, [sdk, threadId, revision]);

  if (list.workflows === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {list.error ?? "Loading workflows…"}
      </p>
    );
  }
  if (list.workflows.length === 0) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        No workflow is linked to this thread or its tasks.
      </p>
    );
  }
  const current =
    list.workflows.find((workflow) => workflow.id === selected) ??
    list.workflows[0]!;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {list.workflows.length > 1 ? (
        <nav
          aria-label="Workflows"
          className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-3 py-2"
        >
          {list.workflows.map((workflow) => (
            <button
              key={workflow.id}
              type="button"
              aria-pressed={workflow.id === current.id}
              className={
                workflow.id === current.id
                  ? "flex max-w-56 shrink-0 items-center gap-1.5 rounded-md bg-secondary px-2 py-1 text-xs"
                  : "flex max-w-56 shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs hover:bg-state-hover"
              }
              onClick={() => setSelected(workflow.id)}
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
          client={client}
          revision={revision}
          workflowId={current.id}
          currentThreadId={threadId}
        />
      </div>
    </div>
  );
}
