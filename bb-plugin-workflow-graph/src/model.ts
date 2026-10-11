// Workflow model: a plan as a directed acyclic graph of steps.
//
// A workflow is its own entity with an id. It links to any number of threads
// and tasks, and a thread or a task can have any number of workflows. Every
// mutation is a pure function that returns a new workflow, so the server can
// validate, store and publish the result in one place and the tests can run
// without a host.
import { z } from "zod";

export const STATUSES = ["todo", "in_progress", "waiting", "done", "skipped", "failed"] as const;
export type NodeStatus = (typeof STATUSES)[number];
export const OWNERS = ["agent", "user"] as const;
export type Owner = (typeof OWNERS)[number];
export const ACTOR_KINDS = ["agent", "user", "system"] as const;

/** Who changed something: an agent in a thread, the user in the app, or the plugin. */
export interface Actor {
  kind: (typeof ACTOR_KINDS)[number];
  threadId: string | null;
}

/** Statuses that unblock the steps after them. */
export const CLOSED: ReadonlySet<NodeStatus> = new Set(["done", "skipped"]);

export const MAX_NODES = 100;
const MAX_NOTES = 50;
const MAX_LINKS = 30;
const MAX_HISTORY = 300;
const MAX_ANCHORS = 50;

export const NODE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const nodeIdSchema = z
  .string()
  .regex(NODE_ID, "step ids use lowercase letters, digits, '-' and '_' (max 48 chars), e.g. send-docs");
export const WORKFLOW_ID = /^wf-[a-z0-9]{6}$/;
export const workflowIdSchema = z.string().regex(WORKFLOW_ID, "workflow ids look like wf-k2p9qa");
export const threadIdSchema = z.string().regex(/^thr_[A-Za-z0-9]+$/, "thread ids look like thr_...");
export const TASK_KEY = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

const isoSchema = z.string().min(1).max(40);
const threadRefSchema = threadIdSchema.nullable();

export const linkSchema = z.object({
  label: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(2000),
});
export type Link = z.infer<typeof linkSchema>;

export const noteSchema = z.object({
  at: isoSchema,
  by: z.enum(ACTOR_KINDS),
  threadId: threadRefSchema,
  text: z.string().max(4000),
});
export type Note = z.infer<typeof noteSchema>;

export const nodeSchema = z.object({
  id: nodeIdSchema,
  title: z.string().trim().min(1).max(120),
  description: z.string().max(4000),
  deps: z.array(nodeIdSchema).max(MAX_NODES),
  owner: z.enum(OWNERS),
  status: z.enum(STATUSES),
  due: isoSchema.nullable(),
  /** What a `waiting` step waits for. */
  waitingFor: z.string().max(1000).nullable(),
  /** The thread that took or finished the step. */
  threadId: threadRefSchema,
  notes: z.array(noteSchema).max(MAX_NOTES),
  links: z.array(linkSchema).max(MAX_LINKS),
  createdAt: isoSchema,
  updatedAt: isoSchema,
  doneAt: isoSchema.nullable(),
});
export type WorkflowNode = z.infer<typeof nodeSchema>;

export const historySchema = z.object({
  at: isoSchema,
  by: z.enum(ACTOR_KINDS),
  threadId: threadRefSchema,
  nodeId: nodeIdSchema.nullable(),
  text: z.string().max(500),
});
export type HistoryEntry = z.infer<typeof historySchema>;

/** A linked task. The key is a snapshot for display; the id is the reference. */
export const taskRefSchema = z.object({ id: z.string().min(1).max(64), key: z.string().min(1).max(40) });
export type TaskRef = z.infer<typeof taskRefSchema>;

export const workflowSchema = z.object({
  version: z.literal(2),
  id: workflowIdSchema,
  title: z.string().trim().min(1).max(160),
  goal: z.string().max(2000),
  threads: z.array(threadIdSchema).max(MAX_ANCHORS),
  tasks: z.array(taskRefSchema).max(MAX_ANCHORS),
  nodes: z.array(nodeSchema).min(1).max(MAX_NODES),
  history: z.array(historySchema).max(MAX_HISTORY),
  createdAt: isoSchema,
  updatedAt: isoSchema,
});
export type Workflow = z.infer<typeof workflowSchema>;

export class WorkflowError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function newWorkflowId(random: () => number = Math.random): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "wf-";
  for (let i = 0; i < 6; i++) id += alphabet[Math.floor(random() * alphabet.length)];
  return id;
}

// --- dates ------------------------------------------------------------------

/** Checks a due value ("2026-11-15", "2026-11-15T18:00") and keeps it as
 * written; "none" or "" clears it. */
export function normalizeDue(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "none") return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00` : trimmed.replace(" ", "T");
  if (!Number.isFinite(Date.parse(normalized))) {
    throw new WorkflowError(`due: cannot read "${value}" as a date`, "bad_date", "Use ISO 8601, e.g. 2026-10-07 or 2026-10-07T15:00.");
  }
  return trimmed;
}

// --- graph queries ----------------------------------------------------------

export function findNode(workflow: Workflow, id: string): WorkflowNode {
  const node = workflow.nodes.find((candidate) => candidate.id === id);
  if (!node) {
    throw new WorkflowError(`no step "${id}" in ${workflow.id}`, "step_not_found", `Run \`bb workflow-graph show -w ${workflow.id}\` for step ids.`);
  }
  return node;
}

/** A todo step whose every dependency is done or skipped. */
export function isReady(workflow: Workflow, node: WorkflowNode): boolean {
  if (node.status !== "todo") return false;
  const byId = new Map(workflow.nodes.map((candidate) => [candidate.id, candidate]));
  return node.deps.every((dep) => {
    const status = byId.get(dep)?.status;
    return status !== undefined && CLOSED.has(status);
  });
}

export function readyNodes(workflow: Workflow): WorkflowNode[] {
  return workflow.nodes.filter((node) => isReady(workflow, node));
}

export interface Counts {
  total: number;
  closed: number;
  ready: number;
  inProgress: number;
  waiting: number;
  failed: number;
}

export function counts(workflow: Workflow): Counts {
  const of = (status: NodeStatus) => workflow.nodes.filter((node) => node.status === status).length;
  return {
    total: workflow.nodes.length,
    closed: workflow.nodes.filter((node) => CLOSED.has(node.status)).length,
    ready: readyNodes(workflow).length,
    inProgress: of("in_progress"),
    waiting: of("waiting"),
    failed: of("failed"),
  };
}

/** Throws on duplicate ids, unknown or self dependencies, and cycles. */
export function validateGraph(nodes: readonly Pick<WorkflowNode, "id" | "deps">[]): void {
  if (nodes.length === 0) throw new WorkflowError("a workflow needs at least one step", "empty_workflow");
  if (nodes.length > MAX_NODES) throw new WorkflowError(`a workflow holds at most ${MAX_NODES} steps`, "too_many_steps");
  const ids = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id)) throw new WorkflowError(`duplicate step id "${node.id}"`, "duplicate_step");
    ids.add(node.id);
  }
  for (const node of nodes) {
    for (const dep of node.deps) {
      if (dep === node.id) throw new WorkflowError(`step "${node.id}" depends on itself`, "self_dependency");
      if (!ids.has(dep)) {
        throw new WorkflowError(`step "${node.id}" comes after unknown step "${dep}"`, "unknown_dependency");
      }
    }
  }
  const cycle = findCycle(nodes);
  if (cycle) {
    throw new WorkflowError(`the steps form a cycle: ${cycle.join(" → ")}`, "cycle", "A workflow is acyclic: remove one of these dependencies.");
  }
}

function findCycle(nodes: readonly Pick<WorkflowNode, "id" | "deps">[]): string[] | null {
  const deps = new Map(nodes.map((node) => [node.id, node.deps]));
  const state = new Map<string, 1 | 2>(); // 1 = on the stack, 2 = finished
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      const seen = state.get(dep);
      if (seen === 1) return [...stack.slice(stack.indexOf(dep)), dep].reverse();
      if (seen === undefined) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const node of nodes) {
    if (state.has(node.id)) continue;
    const found = visit(node.id);
    if (found) return found;
  }
  return null;
}

/** Steps in dependency order; ties keep the stored order. */
export function topoOrder(workflow: Workflow): WorkflowNode[] {
  const index = new Map(workflow.nodes.map((node, i) => [node.id, i]));
  const placed = new Set<string>();
  const out: WorkflowNode[] = [];
  while (out.length < workflow.nodes.length) {
    const next = workflow.nodes.find(
      (node) => !placed.has(node.id) && node.deps.every((dep) => placed.has(dep) || !index.has(dep)),
    );
    if (!next) break; // unreachable for a validated graph
    placed.add(next.id);
    out.push(next);
  }
  return out;
}

// --- plan input -------------------------------------------------------------

/** Accept the dependency spellings agents reach for and map them to `after`. */
function normalizePlanNode(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const { deps, depends_on, dependsOn, desc, ...rest } = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest };
  const after = rest.after ?? deps ?? depends_on ?? dependsOn;
  if (after !== undefined) out.after = typeof after === "string" ? [after] : after;
  if (desc !== undefined && rest.description === undefined) out.description = desc;
  return out;
}

export const planNodeSchema = z.preprocess(
  normalizePlanNode,
  z
    .object({
      id: nodeIdSchema,
      title: z.string().trim().min(1).max(120),
      description: z.string().max(4000).optional(),
      after: z.array(nodeIdSchema).max(MAX_NODES).optional(),
      owner: z.enum(OWNERS).optional(),
      due: z.string().max(40).nullable().optional(),
      status: z.enum(["todo", "in_progress", "done", "skipped"]).optional(),
    })
    .strict(),
);
export type PlanNode = z.infer<typeof planNodeSchema>;

export const planSchema = z.preprocess(
  (raw) => (Array.isArray(raw) ? { nodes: raw } : raw),
  z
    .object({
      title: z.string().trim().min(1).max(160).optional(),
      goal: z.string().max(2000).optional(),
      nodes: z.array(planNodeSchema).min(1).max(MAX_NODES),
    })
    .strict(),
);
export type Plan = z.infer<typeof planSchema>;

/** Parses plan JSON text into a typed plan with readable errors. */
export function parsePlan(text: string): Plan {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new WorkflowError(`plan is not valid JSON: ${(error as Error).message}`, "bad_plan");
  }
  const parsed = planSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const where = issue.path.length > 0 ? issue.path.join(".") : "plan";
    throw new WorkflowError(
      `plan: ${where}: ${issue.message}`,
      "bad_plan",
      'Expected {"title":"...","nodes":[{"id":"send-docs","title":"Send the documents","after":["fill-docs"]}]}.',
    );
  }
  return parsed.data;
}

// --- mutations --------------------------------------------------------------

function log(workflow: Workflow, at: string, actor: Actor, nodeId: string | null, text: string): HistoryEntry[] {
  return [...workflow.history, { at, by: actor.kind, threadId: actor.threadId, nodeId, text: text.slice(0, 500) }].slice(-MAX_HISTORY);
}

function withNote(node: WorkflowNode, at: string, actor: Actor, text: string | undefined): Note[] {
  if (!text?.trim()) return node.notes;
  return [...node.notes, { at, by: actor.kind, threadId: actor.threadId, text: text.trim() }].slice(-MAX_NOTES);
}

function withLinks(node: WorkflowNode, links: readonly Link[] | undefined): Link[] {
  if (!links?.length) return node.links;
  const merged = [...node.links];
  for (const link of links) {
    const index = merged.findIndex((existing) => existing.url === link.url);
    if (index >= 0) merged[index] = link;
    else merged.push(link);
  }
  return merged.slice(-MAX_LINKS);
}

function replaceNode(workflow: Workflow, node: WorkflowNode, at: string, history: HistoryEntry[]): Workflow {
  return {
    ...workflow,
    nodes: workflow.nodes.map((candidate) => (candidate.id === node.id ? node : candidate)),
    history,
    updatedAt: at,
  };
}

export interface Anchors {
  threads: string[];
  tasks: TaskRef[];
}

export function createWorkflow(
  id: string,
  plan: Plan,
  fallbackTitle: string,
  anchors: Anchors,
  actor: Actor,
  at: string,
): Workflow {
  const nodes: WorkflowNode[] = plan.nodes.map((input) => {
    const status = input.status ?? "todo";
    return {
      id: input.id,
      title: input.title,
      description: input.description ?? "",
      deps: [...new Set(input.after ?? [])],
      owner: input.owner ?? "agent",
      status,
      due: normalizeDue(input.due),
      waitingFor: null,
      threadId: null,
      notes: [],
      links: [],
      createdAt: at,
      updatedAt: at,
      doneAt: CLOSED.has(status) ? at : null,
    };
  });
  validateGraph(nodes);
  const workflow: Workflow = {
    version: 2,
    id,
    title: plan.title ?? fallbackTitle,
    goal: plan.goal ?? "",
    threads: [...new Set(anchors.threads)],
    tasks: dedupeTasks(anchors.tasks),
    nodes,
    history: [],
    createdAt: at,
    updatedAt: at,
  };
  return { ...workflow, history: log(workflow, at, actor, null, `Created with ${nodes.length} steps`) };
}

function dedupeTasks(tasks: readonly TaskRef[]): TaskRef[] {
  const seen = new Map<string, TaskRef>();
  for (const task of tasks) seen.set(task.id, task);
  return [...seen.values()];
}

export interface NodeFields {
  title?: string;
  description?: string;
  after?: string[];
  owner?: Owner;
  due?: string | null;
}

export function addNode(
  workflow: Workflow,
  id: string,
  fields: NodeFields & { title: string; before?: string[] },
  actor: Actor,
  at: string,
): Workflow {
  if (workflow.nodes.some((node) => node.id === id)) {
    throw new WorkflowError(`step "${id}" already exists`, "duplicate_step", "Pick another id or use `bb workflow-graph edit`.");
  }
  const node: WorkflowNode = {
    id: nodeIdSchema.parse(id),
    title: fields.title.trim(),
    description: fields.description ?? "",
    deps: [...new Set(fields.after ?? [])],
    owner: fields.owner ?? "agent",
    status: "todo",
    due: normalizeDue(fields.due ?? null),
    waitingFor: null,
    threadId: null,
    notes: [],
    links: [],
    createdAt: at,
    updatedAt: at,
    doneAt: null,
  };
  const before = new Set(fields.before ?? []);
  for (const target of before) findNode(workflow, target);
  const nodes = [
    ...workflow.nodes.map((existing) =>
      before.has(existing.id) ? { ...existing, deps: [...new Set([...existing.deps, id])], updatedAt: at } : existing,
    ),
    node,
  ];
  validateGraph(nodes);
  return { ...workflow, nodes, history: log(workflow, at, actor, id, `Added "${node.title}"`), updatedAt: at };
}

export function editNode(workflow: Workflow, id: string, fields: NodeFields, actor: Actor, at: string): Workflow {
  const node = findNode(workflow, id);
  const next: WorkflowNode = {
    ...node,
    title: fields.title?.trim() || node.title,
    description: fields.description ?? node.description,
    deps: fields.after ? [...new Set(fields.after)] : node.deps,
    owner: fields.owner ?? node.owner,
    due: fields.due === undefined ? node.due : normalizeDue(fields.due),
    updatedAt: at,
  };
  const nodes = workflow.nodes.map((candidate) => (candidate.id === id ? next : candidate));
  validateGraph(nodes);
  return { ...workflow, nodes, history: log(workflow, at, actor, id, "Edited"), updatedAt: at };
}

/** Removes a step; the steps after it inherit its dependencies, so the order
 * around the gap is kept. */
export function removeNode(workflow: Workflow, id: string, actor: Actor, at: string): Workflow {
  const node = findNode(workflow, id);
  if (workflow.nodes.length === 1) {
    throw new WorkflowError("cannot remove the last step", "last_step", "Use `bb workflow-graph delete --yes` to drop the workflow.");
  }
  const nodes = workflow.nodes
    .filter((candidate) => candidate.id !== id)
    .map((candidate) =>
      candidate.deps.includes(id)
        ? {
            ...candidate,
            deps: [...new Set([...candidate.deps.filter((dep) => dep !== id), ...node.deps])],
            updatedAt: at,
          }
        : candidate,
    );
  validateGraph(nodes);
  return { ...workflow, nodes, history: log(workflow, at, actor, null, `Removed "${node.title}"`), updatedAt: at };
}

const STATUS_VERB: Record<NodeStatus, string> = {
  todo: "Reopened",
  in_progress: "Started",
  waiting: "Waiting",
  done: "Done",
  skipped: "Skipped",
  failed: "Failed",
};

export interface StatusChange {
  workflow: Workflow;
  /** Steps that became ready because of this change. */
  unblocked: WorkflowNode[];
  /** Dependencies of the step that were still open. */
  openDeps: string[];
}

export function setStatus(
  workflow: Workflow,
  id: string,
  status: NodeStatus,
  actor: Actor,
  at: string,
  extra: { note?: string; links?: Link[]; waitingFor?: string } = {},
): StatusChange {
  const node = findNode(workflow, id);
  if (status === "waiting" && !extra.waitingFor?.trim()) {
    throw new WorkflowError("a waiting step needs a reason", "no_reason", 'Pass --for "what the step waits for".');
  }
  const readyBefore = new Set(readyNodes(workflow).map((ready) => ready.id));
  // The thread that starts or finishes a step owns it; reopening frees it.
  const takes = actor.threadId !== null && (status === "in_progress" || status === "done" || status === "waiting");
  const next: WorkflowNode = {
    ...node,
    status,
    waitingFor: status === "waiting" ? extra.waitingFor!.trim() : null,
    threadId: status === "todo" ? null : takes ? actor.threadId : node.threadId,
    notes: withNote(node, at, actor, extra.note),
    links: withLinks(node, extra.links),
    doneAt: CLOSED.has(status) ? at : null,
    updatedAt: at,
  };
  const detail = status === "waiting" ? `: ${next.waitingFor}` : extra.note ? `: ${extra.note}` : "";
  const updated = replaceNode(workflow, next, at, log(workflow, at, actor, id, `${STATUS_VERB[status]}${detail}`));
  const byId = new Map(workflow.nodes.map((candidate) => [candidate.id, candidate]));
  return {
    workflow: updated,
    unblocked: readyNodes(updated).filter((ready) => !readyBefore.has(ready.id)),
    openDeps: node.deps.filter((dep) => !CLOSED.has(byId.get(dep)?.status ?? "todo")),
  };
}

/** setStatus for several steps at once, in the given order. All ids must
 * exist; the change is one write, so it applies fully or not at all. */
export function setStatuses(
  workflow: Workflow,
  ids: readonly string[],
  status: NodeStatus,
  actor: Actor,
  at: string,
  extra: { note?: string; links?: Link[]; waitingFor?: string } = {},
): StatusChange {
  const unique = [...new Set(ids)];
  if (unique.length === 0) throw new WorkflowError("name at least one step", "no_step");
  for (const id of unique) findNode(workflow, id);
  const readyBefore = new Set(readyNodes(workflow).map((ready) => ready.id));
  let updated = workflow;
  for (const id of unique) updated = setStatus(updated, id, status, actor, at, extra).workflow;
  const named = new Set(unique);
  const byId = new Map(updated.nodes.map((node) => [node.id, node]));
  const openDeps = new Set(
    unique.flatMap((id) => byId.get(id)!.deps.filter((dep) => !named.has(dep) && !CLOSED.has(byId.get(dep)?.status ?? "todo"))),
  );
  return {
    workflow: updated,
    unblocked: readyNodes(updated).filter((ready) => !readyBefore.has(ready.id) && !named.has(ready.id)),
    openDeps: [...openDeps],
  };
}

export function addNote(workflow: Workflow, id: string, text: string, links: Link[], actor: Actor, at: string): Workflow {
  const node = findNode(workflow, id);
  const next = { ...node, notes: withNote(node, at, actor, text), links: withLinks(node, links), updatedAt: at };
  return replaceNode(workflow, next, at, log(workflow, at, actor, id, `Note: ${text}`));
}

export function setMeta(workflow: Workflow, fields: { title?: string; goal?: string }, actor: Actor, at: string): Workflow {
  return {
    ...workflow,
    title: fields.title?.trim() || workflow.title,
    goal: fields.goal ?? workflow.goal,
    history: log(workflow, at, actor, null, "Renamed"),
    updatedAt: at,
  };
}

// --- links to threads and tasks ---------------------------------------------

export function linkAnchors(workflow: Workflow, anchors: Anchors, actor: Actor, at: string): Workflow {
  const threads = [...new Set([...workflow.threads, ...anchors.threads])];
  const tasks = dedupeTasks([...workflow.tasks, ...anchors.tasks]);
  if (threads.length > MAX_ANCHORS || tasks.length > MAX_ANCHORS) {
    throw new WorkflowError(`a workflow links at most ${MAX_ANCHORS} threads and ${MAX_ANCHORS} tasks`, "too_many_links");
  }
  const added = [...anchors.threads, ...anchors.tasks.map((task) => task.key)].join(", ");
  return { ...workflow, threads, tasks, history: log(workflow, at, actor, null, `Linked ${added}`), updatedAt: at };
}

export function unlinkAnchors(workflow: Workflow, anchors: { threads: string[]; taskIds: string[] }, actor: Actor, at: string): Workflow {
  const threads = workflow.threads.filter((id) => !anchors.threads.includes(id));
  const tasks = workflow.tasks.filter((task) => !anchors.taskIds.includes(task.id));
  const removed = [
    ...anchors.threads,
    ...workflow.tasks.filter((task) => anchors.taskIds.includes(task.id)).map((task) => task.key),
  ].join(", ");
  return { ...workflow, threads, tasks, history: log(workflow, at, actor, null, `Unlinked ${removed}`), updatedAt: at };
}

// --- storage migration ------------------------------------------------------

/** Converts a version-1 workflow (one per thread, with scheduled waits). */
export function migrateV1(raw: unknown, id: string): Workflow | null {
  if (typeof raw !== "object" || raw === null || (raw as { version?: unknown }).version !== 1) return null;
  const old = raw as {
    threadId: string;
    title: string;
    goal: string;
    nodes: (Record<string, unknown> & { wait?: { condition?: string } | null; notes?: Record<string, unknown>[] })[];
    history: Record<string, unknown>[];
    createdAt: string;
    updatedAt: string;
  };
  const candidate = {
    version: 2,
    id,
    title: old.title,
    goal: old.goal,
    threads: [old.threadId],
    tasks: [],
    nodes: old.nodes.map(({ wait, notes, ...node }) => ({
      ...node,
      waitingFor: node.status === "waiting" ? (wait?.condition ?? "outside event") : null,
      threadId: null,
      notes: (notes ?? []).map((note) => ({ ...note, threadId: null })),
    })),
    history: old.history.map((entry) => ({ ...entry, threadId: null })),
    createdAt: old.createdAt,
    updatedAt: old.updatedAt,
  };
  const parsed = workflowSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
