import { useCallback, useEffect, useState } from "react";
import { UrlLink, useSdk } from "@get-bb/plugin-sdk/app";
import { z } from "zod";

// Workflows (plans as graphs of steps) come from the optional workflow-graph
// plugin. The section asks it for the task's workflows and hides itself when
// the plugin is missing, disabled, or fails.
export const WORKFLOW_PLUGIN_ID = "workflow-graph";
const WORKFLOWS_PAGE = `/plugins/${WORKFLOW_PLUGIN_ID}/workflows`;
// workflow-graph's realtime channel is its own, so the list polls instead.
const REFRESH_MS = 15_000;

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

function WorkflowCard({ workflow }: { workflow: TaskWorkflow }) {
  const { counts } = workflow;
  const percent = counts.total ? (100 * counts.closed) / counts.total : 0;
  const extra = [
    counts.inProgress ? `${counts.inProgress} in progress` : null,
    counts.waiting ? `${counts.waiting} waiting` : null,
    counts.failed ? `${counts.failed} failed` : null,
  ].filter(Boolean);
  return (
    <UrlLink
      href={`${WORKFLOWS_PAGE}/${encodeURIComponent(workflow.id)}`}
      aria-label={`Open workflow ${workflow.title}`}
      className="mb-2 block space-y-1.5 rounded-md border border-border bg-card px-3 py-2 shadow-2xs hover:border-input"
    >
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
    </UrlLink>
  );
}

export function WorkflowsSection({ taskId }: { taskId: string }) {
  const workflows = useTaskWorkflows(taskId);
  if (!workflows?.length) return null;
  return (
    <section className="mt-6">
      <div className="mb-2 pt-1.5 text-xs font-semibold text-muted-foreground">
        Workflows
      </div>
      {workflows.map((workflow) => (
        <WorkflowCard key={workflow.id} workflow={workflow} />
      ))}
    </section>
  );
}
