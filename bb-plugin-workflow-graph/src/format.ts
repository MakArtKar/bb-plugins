// Plain-text views of workflows: CLI output and the per-thread agent
// instructions.
import { counts, isReady, readyNodes, topoOrder, type NodeStatus, type Workflow, type WorkflowNode } from "./model";

const MARK: Record<NodeStatus, string> = {
  todo: "[ ]",
  in_progress: "[>]",
  waiting: "[~]",
  done: "[x]",
  skipped: "[-]",
  failed: "[!]",
};

export const LEGEND = "Legend: [ ] todo  [>] in progress  [~] waiting  [x] done  [-] skipped  [!] failed";

/** Short names for threads in output; unknown threads print their id. */
export type ThreadNames = ReadonlyMap<string, string>;

const threadName = (names: ThreadNames, id: string, current: string | null) =>
  id === current ? "this thread" : names.has(id) ? `"${names.get(id)}" (${id})` : id;

export function headline(workflow: Workflow): string {
  const c = counts(workflow);
  const extra = [c.inProgress ? `${c.inProgress} in progress` : null, c.waiting ? `${c.waiting} waiting` : null, c.failed ? `${c.failed} failed` : null];
  return `${workflow.id}  ${workflow.title} — ${c.closed}/${c.total} done${extra.some(Boolean) ? `, ${extra.filter(Boolean).join(", ")}` : ""}`;
}

export function anchorsLine(workflow: Workflow, names: ThreadNames, current: string | null): string {
  const parts = [
    ...workflow.tasks.map((task) => `task ${task.key}`),
    ...workflow.threads.map((id) => `thread ${threadName(names, id, current)}`),
  ];
  return parts.length ? `Linked to: ${parts.join(", ")}` : "Linked to: nothing";
}

function nodeLine(workflow: Workflow, node: WorkflowNode, width: number, names: ThreadNames, current: string | null): string {
  const tags = [
    isReady(workflow, node) ? "READY" : null,
    node.owner === "user" ? "user" : null,
    node.threadId && node.status !== "todo" ? `by ${threadName(names, node.threadId, current)}` : null,
    node.due ? `due ${node.due}` : null,
    node.deps.length ? `after ${node.deps.join(", ")}` : null,
  ].filter(Boolean);
  return `${MARK[node.status]} ${node.id.padEnd(width)}  ${node.title}${tags.length ? `  (${tags.join("; ")})` : ""}`;
}

export function formatWorkflow(workflow: Workflow, names: ThreadNames, current: string | null, detail = false): string {
  const order = topoOrder(workflow);
  const width = Math.max(...order.map((node) => node.id.length));
  const lines = [`Workflow ${headline(workflow)}`];
  if (workflow.goal) lines.push(`Goal: ${workflow.goal}`);
  lines.push(anchorsLine(workflow, names, current), "");
  for (const node of order) {
    lines.push(nodeLine(workflow, node, width, names, current));
    const indent = " ".repeat(width + 6);
    if (node.status === "waiting" && node.waitingFor) lines.push(`${indent}waiting for: ${node.waitingFor}`);
    if (detail && node.description) lines.push(`${indent}${node.description.replace(/\n+/g, " ").slice(0, 300)}`);
    const lastNote = node.notes.at(-1);
    if (lastNote && (detail || node.status !== "todo")) {
      lines.push(`${indent}note: ${lastNote.text.replace(/\n+/g, " ").slice(0, detail ? 400 : 160)}`);
    }
    if (detail) for (const link of node.links) lines.push(`${indent}${link.label}: ${link.url}`);
  }
  const ready = readyNodes(workflow);
  lines.push("", ready.length ? `Ready now: ${ready.map((node) => node.id).join(", ")}` : "Ready now: none", LEGEND);
  return lines.join("\n");
}

export function formatNode(workflow: Workflow, node: WorkflowNode, names: ThreadNames, current: string | null): string {
  const lines = [
    `${MARK[node.status]} ${node.id}: ${node.title}   (workflow ${workflow.id})`,
    `status: ${node.status}${isReady(workflow, node) ? " (ready)" : ""}; owner: ${node.owner}${node.threadId ? `; by ${threadName(names, node.threadId, current)}` : ""}`,
  ];
  if (node.deps.length) lines.push(`after: ${node.deps.join(", ")}`);
  const after = workflow.nodes.filter((other) => other.deps.includes(node.id)).map((other) => other.id);
  if (after.length) lines.push(`before: ${after.join(", ")}`);
  if (node.due) lines.push(`due: ${node.due}`);
  if (node.waitingFor && node.status === "waiting") lines.push(`waiting for: ${node.waitingFor}`);
  if (node.description) lines.push("", node.description);
  if (node.links.length) lines.push("", ...node.links.map((link) => `${link.label}: ${link.url}`));
  if (node.notes.length) lines.push("", ...node.notes.map((note) => `${note.at.slice(0, 16).replace("T", " ")} ${note.by}: ${note.text}`));
  return lines.join("\n");
}

/** One-line result for a status change, with the steps it unblocked. */
export function changeSummary(text: string, unblocked: readonly WorkflowNode[], openDeps: readonly string[]): string {
  const lines = [text];
  if (openDeps.length) lines.push(`Note: steps before it are still open: ${openDeps.join(", ")}`);
  if (unblocked.length) {
    lines.push(`Now ready: ${unblocked.map((node) => `${node.id} (${node.title}${node.owner === "user" ? ", user" : ""})`).join("; ")}`);
  }
  return lines.join("\n");
}

export interface VisibleWorkflow {
  workflow: Workflow;
  /** How the thread sees it: "thread" for a direct link, else task keys. */
  via: string[];
}

// The rules every thread follows with the plans it sees. A request rarely
// maps to exactly one step: the agent does what it was asked and keeps the
// plan in step with it.
const reconcileRules = (workflowId = "<id>") => [
  "Do the work you were asked for, and keep the plan in step with it (workflow-graph skill):",
  `- Before you start, compare the request with the plan (\`bb workflow-graph show -w ${workflowId}\`). It may cover several steps, one, or none, or work the plan does not have yet.`,
  "- `start` the steps you take on (several ids at once are fine). Leave steps that other threads hold.",
  "- When the work differs from the plan, change the plan: `add` steps for new work, `edit` or `remove` steps that no longer fit.",
  "- As work finishes, close each step it settles: `done <step> [<step>...] --note \"...\" --link 'label=url'`, `fail` with the reason, `skip` what became unnecessary. Mark nothing done without evidence.",
  "- Before you report back, run `show` again and check that the plan matches what you did.",
];

/** Instructions for a thread that sees one or more workflows. Providers keep
 * a session's instructions, so the counts here can be old. */
export function threadInstructions(visible: readonly VisibleWorkflow[], threadId: string): string {
  const lines = ["Workflows this thread sees (plans as graphs of steps, shown in the Workflow tab):"];
  for (const { workflow, via } of visible.slice(0, 8)) {
    const c = counts(workflow);
    const mine = workflow.nodes.filter((node) => node.threadId === threadId && !["done", "skipped", "todo"].includes(node.status));
    const source = via.map((item) => (item === "thread" ? "this thread" : `task ${item}`)).join(", ");
    lines.push(
      `- ${workflow.id} "${workflow.title}" via ${source}: ${c.closed}/${c.total} done when this was written.` +
        (mine.length ? ` Yours in progress: ${mine.map((node) => node.id).join(", ")}.` : ""),
    );
  }
  if (visible.length > 8) lines.push(`- and ${visible.length - 8} more: \`bb workflow-graph list\``);
  lines.push(...reconcileRules(visible.length === 1 ? visible[0]!.workflow.id : undefined));
  return lines.join("\n");
}

/** The Workflows section of a task thread's first message: the current plan
 * of each workflow linked to the task, and the rules above. */
export function taskBrief(workflows: readonly Workflow[], names: ThreadNames): string | null {
  if (workflows.length === 0) return null;
  const plans = workflows.slice(0, 4).map((workflow) => formatWorkflow(workflow, names, null));
  if (workflows.length > 4) plans.push(`... and ${workflows.length - 4} more: bb workflow-graph list`);
  return [
    `This task has ${workflows.length === 1 ? "a workflow" : `${workflows.length} workflows`}: a plan as a graph of steps, shared by the task's threads. Current state:`,
    "",
    "```",
    plans.join("\n\n"),
    "```",
    "",
    ...reconcileRules(workflows.length === 1 ? workflows[0]!.id : undefined),
  ].join("\n");
}
