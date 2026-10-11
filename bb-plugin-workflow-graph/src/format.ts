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

/** Instructions for a thread that sees one or more workflows. */
export function threadInstructions(visible: readonly VisibleWorkflow[], threadId: string): string {
  const lines = ["Workflows (plans with progress, shown in the Workflow tab) linked to this thread:"];
  for (const { workflow, via } of visible.slice(0, 8)) {
    const c = counts(workflow);
    const mine = workflow.nodes.filter((node) => node.threadId === threadId && !["done", "skipped", "todo"].includes(node.status));
    const ready = readyNodes(workflow).slice(0, 8);
    const source = via.map((item) => (item === "thread" ? "this thread" : `task ${item}`)).join(", ");
    lines.push(
      `- ${workflow.id} "${workflow.title}" via ${source}: ${c.closed}/${c.total} done.` +
        (mine.length ? ` Yours in progress: ${mine.map((node) => node.id).join(", ")}.` : "") +
        (ready.length ? ` Ready: ${ready.map((node) => node.id).join(", ")}.` : ""),
    );
  }
  if (visible.length > 8) lines.push(`- and ${visible.length - 8} more: \`bb workflow-graph list\``);
  lines.push(
    "Work according to these plans (workflow-graph skill): run `bb workflow-graph show -w <id>` before you act on one,",
    "mark the steps you take with `start`, close them with `done`/`skip`/`fail`, and change the plan with `add`/`edit`/`remove` when the work differs.",
    "You can do only part of a plan; leave the other steps for other threads or the user.",
  );
  return lines.join("\n");
}
