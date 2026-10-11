// bb-plugin-workflow-graph — workflows: plans as directed acyclic graphs of
// steps, with progress.
//
// - A workflow is its own entity (wf-xxxxxx). It links to any number of
//   threads and tasks; a thread sees the workflows linked to it directly and
//   the workflows of the tasks it works on.
// - Agents create and update workflows with `bb workflow-graph` (see
//   skills/workflow-graph/SKILL.md). Threads that see a workflow get short
//   instructions to work by the plan and keep it current.
// - The UI: a Workflow tab in the thread's right panel (inserted after Thread
//   Info and Diff when a thread first sees a workflow) and a Workflows page in
//   the sidebar with every workflow.
// - Task links go through the Tasks plugin's RPC (the group-tasks fork, else
//   the built-in Tasks). Without Tasks, thread links still work.
import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  addNode,
  addNote,
  counts,
  createWorkflow,
  editNode,
  findNode,
  linkAnchors,
  linkSchema,
  migrateV1,
  newWorkflowId,
  nodeIdSchema,
  OWNERS,
  parsePlan,
  removeNode,
  setMeta,
  setStatus,
  setStatuses,
  TASK_KEY,
  threadIdSchema,
  unlinkAnchors,
  workflowIdSchema,
  workflowSchema,
  WorkflowError,
  type Actor,
  type Anchors,
  type Link,
  type NodeStatus,
  type TaskRef,
  type Workflow,
} from "./src/model";
import {
  anchorsLine,
  changeSummary,
  formatNode,
  formatWorkflow,
  headline,
  taskBrief,
  threadInstructions,
  type VisibleWorkflow,
} from "./src/format";

export type { Counts, Link, Note, NodeStatus, Owner, Workflow, WorkflowNode } from "./src/model";

const threadInfoSchema = z.object({ id: z.string(), title: z.string() });
const taskInfoSchema = z.object({
  id: z.string(),
  key: z.string(),
  title: z.string().nullable(),
  status: z.string().nullable(),
});
const summarySchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  counts: z.object({
    total: z.number(),
    closed: z.number(),
    ready: z.number(),
    inProgress: z.number(),
    waiting: z.number(),
    failed: z.number(),
  }),
  threads: z.array(threadInfoSchema),
  tasks: z.array(taskInfoSchema),
  /** For a thread's list: "thread" for a direct link, else task keys. */
  via: z.array(z.string()),
  updatedAt: z.string(),
});
export type WorkflowSummary = z.infer<typeof summarySchema>;
export type ThreadInfo = z.infer<typeof threadInfoSchema>;
export type TaskInfo = z.infer<typeof taskInfoSchema>;

const workflowInput = z.object({ workflowId: workflowIdSchema }).strict();

export const rpcContract = defineRpcContract({
  list: {
    input: z.object({ threadId: threadIdSchema.nullable() }).strict(),
    output: z.object({ workflows: z.array(summarySchema), tasksAvailable: z.boolean() }),
  },
  /** Workflows linked to a task, newest first. The Tasks plugin's task page
   * calls this; it hides its Workflows section when the call fails. */
  listForTask: {
    input: z.object({ taskId: z.string().min(1) }).strict(),
    output: z.object({ workflows: z.array(summarySchema) }),
  },
  /** The Workflows section for a task thread's first message (current plans
   * and how to keep them in step); null when no workflow is linked. */
  taskBrief: {
    input: z.object({ taskId: z.string().min(1) }).strict(),
    output: z.object({ text: z.string().nullable() }),
  },
  get: {
    input: workflowInput,
    output: z.object({ workflow: workflowSchema.nullable(), threads: z.array(threadInfoSchema), tasks: z.array(taskInfoSchema) }),
  },
  setStatus: {
    input: workflowInput.extend({ nodeId: nodeIdSchema, status: z.enum(["todo", "in_progress", "done", "skipped"]) }).strict(),
    output: z.object({ unblocked: z.array(z.string()) }),
  },
  remove: { input: workflowInput, output: z.object({ ok: z.literal(true) }) },
});

export const CHANGED = "workflow-changed";
const KEY_PREFIX = "workflow:";
const LEGACY_PREFIX = "wf:";
const OFFERED_KEY = "offered-tabs";
const TAB_ACTION_ID = "workflow";
const TAB_TITLE = "Workflow";
const TASKS_PLUGIN_IDS = ["group-tasks", "tasks"] as const;
// The app's lists may lag this long; CLI commands and turns read fresh data.
const TASK_THREADS_TTL_MS = 5_000;
const TASK_INFO_TTL_MS = 30_000;
const THREAD_NAME_TTL_MS = 60_000;
const HOOK_TIMEOUT_MS = 2_000;

const taskOutput = z.object({
  task: z.object({ id: z.string(), key: z.string(), title: z.string(), status: z.string() }).passthrough().nullable(),
});
const taskThreadsOutput = z.object({ taskThreads: z.array(z.object({ threadId: z.string() }).passthrough()) });

const timeout = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms))]);

export default async function plugin(bb: BbPluginApi) {
  // --- storage -------------------------------------------------------------
  const store = new Map<string, Workflow>();

  async function save(workflow: Workflow) {
    store.set(workflow.id, workflow);
    await bb.storage.kv.set(KEY_PREFIX + workflow.id, workflow);
    bb.realtime.publish(CHANGED, { workflowId: workflow.id });
  }

  async function drop(workflowId: string) {
    store.delete(workflowId);
    await bb.storage.kv.delete(KEY_PREFIX + workflowId);
    bb.realtime.publish(CHANGED, { workflowId });
  }

  function freshId(): string {
    for (;;) {
      const id = newWorkflowId();
      if (!store.has(id)) return id;
    }
  }

  for (const key of await bb.storage.kv.list(KEY_PREFIX)) {
    const parsed = workflowSchema.safeParse(await bb.storage.kv.get<unknown>(key));
    if (parsed.success) store.set(parsed.data.id, parsed.data);
    else bb.log.warn(`skipping unreadable ${key}: ${parsed.error.issues[0]?.message}`);
  }
  // Version 1 kept one workflow per thread under wf:<threadId>.
  for (const key of await bb.storage.kv.list(LEGACY_PREFIX)) {
    const migrated = migrateV1(await bb.storage.kv.get<unknown>(key), freshId());
    if (migrated) {
      await save(migrated);
      bb.log.info(`migrated ${key} to ${migrated.id}`);
    } else {
      bb.log.warn(`could not migrate ${key}; left in place`);
      continue;
    }
    await bb.storage.kv.delete(key);
  }

  // Mutations of one workflow run one at a time.
  const queues = new Map<string, Promise<unknown>>();
  function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => queues.get(key) === tail && queues.delete(key));
    return run;
  }

  function mustGet(workflowId: string): Workflow {
    const workflow = store.get(workflowId);
    if (!workflow) {
      throw new WorkflowError(`no workflow ${workflowId}`, "workflow_not_found", "Run `bb workflow-graph list --all` for ids.");
    }
    return workflow;
  }

  /** Applies `change` to the latest stored workflow and saves the result. */
  function mutate<T extends { workflow: Workflow }>(workflowId: string, change: (workflow: Workflow) => T): Promise<T> {
    return serialized(workflowId, async () => {
      const result = change(mustGet(workflowId));
      await save(result.workflow);
      return result;
    });
  }

  // --- Tasks bridge --------------------------------------------------------
  let tasksPluginId: string | null = null;

  async function callTasks<T>(method: string, input: Record<string, string>, outputSchema: z.ZodType<T>): Promise<T> {
    const candidates = tasksPluginId ? [tasksPluginId] : TASKS_PLUGIN_IDS;
    for (const pluginId of candidates) {
      try {
        const output = await bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema: outputSchema as never });
        tasksPluginId = pluginId;
        return output as T;
      } catch (error) {
        bb.log.debug(`tasks rpc ${pluginId}.${method} failed: ${String(error)}`);
      }
    }
    tasksPluginId = null;
    throw new WorkflowError("the Tasks plugin is not available", "tasks_unavailable", "Enable group-tasks or the built-in Tasks plugin.");
  }

  const taskInfo = new Map<string, { info: TaskInfo; at: number }>();
  async function describeTask(ref: TaskRef): Promise<TaskInfo> {
    const cached = taskInfo.get(ref.id);
    if (cached && Date.now() - cached.at < TASK_INFO_TTL_MS) return cached.info;
    try {
      const { task } = await callTasks("getTask", { taskId: ref.id }, taskOutput);
      const info = task
        ? { id: task.id, key: task.key, title: task.title, status: task.status }
        : { id: ref.id, key: ref.key, title: null, status: "deleted" };
      taskInfo.set(ref.id, { info, at: Date.now() });
      return info;
    } catch {
      return { id: ref.id, key: ref.key, title: null, status: null };
    }
  }

  async function resolveTaskKey(key: string): Promise<TaskRef> {
    const { task } = await callTasks("getTaskByKey", { taskKey: key.toUpperCase() }, taskOutput);
    if (!task) throw new WorkflowError(`no task ${key}`, "task_not_found", "Check the key with `bb tasks show <KEY>`.");
    taskInfo.set(task.id, { info: { id: task.id, key: task.key, title: task.title, status: task.status }, at: Date.now() });
    return { id: task.id, key: task.key };
  }

  // taskId → the threads attached to the task, refreshed on demand.
  const taskThreads = new Map<string, { threads: Set<string>; at: number }>();
  async function refreshTaskThreads(maxAgeMs: number, only?: readonly string[]) {
    const ids = new Set(only ?? [...store.values()].flatMap((workflow) => workflow.tasks.map((task) => task.id)));
    await Promise.all(
      [...ids].map(async (taskId) => {
        const cached = taskThreads.get(taskId);
        if (cached && Date.now() - cached.at < maxAgeMs) return;
        try {
          const output = await callTasks("listTaskThreads", { taskId }, taskThreadsOutput);
          taskThreads.set(taskId, { threads: new Set(output.taskThreads.map((row) => row.threadId)), at: Date.now() });
        } catch (error) {
          bb.log.debug(`task threads for ${taskId}: ${String(error)}`);
        }
      }),
    );
  }

  /** Workflows a thread sees, newest first. Synchronous: uses the caches. */
  function visibleTo(threadId: string): VisibleWorkflow[] {
    const out: VisibleWorkflow[] = [];
    for (const workflow of store.values()) {
      const via = workflow.threads.includes(threadId) ? ["thread"] : [];
      for (const task of workflow.tasks) if (taskThreads.get(task.id)?.threads.has(threadId)) via.push(task.key);
      if (via.length) out.push({ workflow, via });
    }
    return out.sort((a, b) => b.workflow.updatedAt.localeCompare(a.workflow.updatedAt));
  }

  // --- threads -------------------------------------------------------------
  const threadNames = new Map<string, { title: string; at: number }>();
  async function threadName(threadId: string): Promise<string> {
    const cached = threadNames.get(threadId);
    if (cached && Date.now() - cached.at < THREAD_NAME_TTL_MS) return cached.title;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      const title = thread.title ?? thread.titleFallback ?? threadId;
      threadNames.set(threadId, { title, at: Date.now() });
      return title;
    } catch {
      return threadId;
    }
  }
  async function namesFor(workflows: readonly Workflow[]): Promise<Map<string, string>> {
    const ids = new Set(workflows.flatMap((workflow) => [...workflow.threads, ...workflow.nodes.flatMap((node) => (node.threadId ? [node.threadId] : []))]));
    return new Map(await Promise.all([...ids].map(async (id) => [id, await threadName(id)] as const)));
  }

  /** Inserts the Workflow tab after Thread Info and Diff unless it is open. */
  async function ensureTab(threadId: string): Promise<boolean> {
    const { revision, tabs } = await bb.sdk.threads.tabs.get({ threadId });
    const isOurs = (tab: (typeof tabs)[number]) =>
      tab.kind === "plugin-panel" && tab.pluginId === bb.pluginId && tab.actionId === TAB_ACTION_ID;
    if (tabs.some(isOurs)) return false;
    const tab = {
      kind: "plugin-panel" as const,
      // Same id the app gives a parameterless panel action, so the launcher
      // focuses this tab instead of opening a second one.
      id: `plugin-panel:${encodeURIComponent(`${bb.pluginId}:${TAB_ACTION_ID}:`)}:none`,
      pluginId: bb.pluginId,
      actionId: TAB_ACTION_ID,
      paramsJson: null,
      title: TAB_TITLE,
    };
    const anchor = Math.max(
      tabs.findIndex((existing) => existing.kind === "git-diff"),
      tabs.findIndex((existing) => existing.kind === "thread-info"),
    );
    const next = [...tabs];
    next.splice(anchor + 1, 0, tab);
    await bb.sdk.threads.tabs.update({ threadId, expectedRevision: revision, tabs: next });
    return true;
  }

  // A thread gets the tab once per workflow it starts to see, so a tab the
  // user closed stays closed until another workflow appears.
  const offered = new Map<string, Set<string>>(
    Object.entries((await bb.storage.kv.get<Record<string, string[]>>(OFFERED_KEY)) ?? {}).map(([threadId, ids]) => [threadId, new Set(ids)]),
  );
  const saveOffered = () =>
    bb.storage.kv.set(OFFERED_KEY, Object.fromEntries([...offered].map(([threadId, ids]) => [threadId, [...ids]])));

  async function offerTab(threadId: string, workflowIds: readonly string[]): Promise<boolean> {
    const seen = offered.get(threadId) ?? new Set<string>();
    const fresh = workflowIds.filter((id) => !seen.has(id));
    if (fresh.length === 0) return false;
    for (const id of fresh) seen.add(id);
    offered.set(threadId, seen);
    await saveOffered();
    try {
      return await ensureTab(threadId);
    } catch (error) {
      bb.log.warn(`could not open the Workflow tab in ${threadId}: ${String(error)}`);
      return false;
    }
  }

  /** Threads that see `workflow` through its links. */
  async function linkedThreads(workflow: Workflow): Promise<Set<string>> {
    await refreshTaskThreads(0, workflow.tasks.map((task) => task.id));
    return new Set([...workflow.threads, ...workflow.tasks.flatMap((task) => [...(taskThreads.get(task.id)?.threads ?? [])])]);
  }

  /** Offers the tab to every thread that sees `workflow` through its links. */
  async function offerToLinked(workflow: Workflow) {
    const threads = await linkedThreads(workflow);
    await Promise.all([...threads].map((threadId) => offerTab(threadId, [workflow.id])));
  }

  /** Closes the Workflow tab in threads that no longer see any workflow. */
  async function closeEmptyTabs(threadIds: Iterable<string>) {
    for (const threadId of threadIds) {
      if (visibleTo(threadId).length > 0) continue;
      try {
        const { revision, tabs } = await bb.sdk.threads.tabs.get({ threadId });
        const next = tabs.filter((tab) => !(tab.kind === "plugin-panel" && tab.pluginId === bb.pluginId && tab.actionId === TAB_ACTION_ID));
        if (next.length !== tabs.length) await bb.sdk.threads.tabs.update({ threadId, expectedRevision: revision, tabs: next });
      } catch (error) {
        bb.log.debug(`could not close the Workflow tab in ${threadId}: ${String(error)}`);
      }
    }
  }

  /** Deletes a workflow and tidies the tabs and tab memory it leaves. */
  async function deleteWorkflow(workflowId: string) {
    const threads = await linkedThreads(mustGet(workflowId));
    await serialized(workflowId, () => drop(workflowId));
    let changed = false;
    for (const ids of offered.values()) changed = ids.delete(workflowId) || changed;
    if (changed) await saveOffered();
    await closeEmptyTabs(threads);
  }

  // Before a turn starts, learn which tasks the thread works on, so the
  // instructions below are current, and show the tab for new workflows.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    if (ctx.attempt !== "start-turn" || store.size === 0) return { action: "proceed" };
    try {
      await timeout(refreshTaskThreads(0), HOOK_TIMEOUT_MS);
    } catch (error) {
      bb.log.debug(`task refresh before dispatch: ${String(error)}`);
    }
    const ids = visibleTo(ctx.thread.id).map((item) => item.workflow.id);
    if (ids.length) void offerTab(ctx.thread.id, ids);
    return { action: "proceed" };
  });

  bb.agents.contributeInstructions(({ threadId }) => {
    const visible = visibleTo(threadId);
    return visible.length ? threadInstructions(visible, threadId) : null;
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    for (const workflow of [...store.values()]) {
      if (!workflow.threads.includes(thread.id)) continue;
      await mutate(workflow.id, (latest) => ({
        workflow: unlinkAnchors(latest, { threads: [thread.id], taskIds: [] }, { kind: "system", threadId: null }, new Date().toISOString()),
      }));
    }
    if (offered.delete(thread.id)) await saveOffered();
  });

  // --- RPC for the app ------------------------------------------------------
  async function summarize(visible: readonly VisibleWorkflow[]): Promise<WorkflowSummary[]> {
    const names = await namesFor(visible.map((item) => item.workflow));
    return Promise.all(
      visible.map(async ({ workflow, via }) => ({
        id: workflow.id,
        title: workflow.title,
        goal: workflow.goal,
        counts: counts(workflow),
        threads: workflow.threads.map((id) => ({ id, title: names.get(id) ?? id })),
        tasks: await Promise.all(workflow.tasks.map(describeTask)),
        via,
        updatedAt: workflow.updatedAt,
      })),
    );
  }

  bb.rpc.register(rpcContract, {
    list: async ({ threadId }) => {
      let visible: VisibleWorkflow[];
      if (threadId) {
        await refreshTaskThreads(TASK_THREADS_TTL_MS).catch(() => undefined);
        visible = visibleTo(threadId);
      } else {
        visible = [...store.values()]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map((workflow) => ({ workflow, via: [] }));
      }
      return { workflows: await summarize(visible), tasksAvailable: tasksPluginId !== null };
    },
    listForTask: async ({ taskId }) => {
      const linked = [...store.values()]
        .filter((workflow) => workflow.tasks.some((task) => task.id === taskId))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((workflow) => ({ workflow, via: [] }));
      return { workflows: await summarize(linked) };
    },
    taskBrief: async ({ taskId }) => {
      const linked = [...store.values()]
        .filter((workflow) => workflow.tasks.some((task) => task.id === taskId))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { text: taskBrief(linked, await namesFor(linked)) };
    },
    get: async ({ workflowId }) => {
      const workflow = store.get(workflowId) ?? null;
      if (!workflow) return { workflow, threads: [], tasks: [] };
      const names = await namesFor([workflow]);
      return {
        workflow,
        threads: [...names].map(([id, title]) => ({ id, title })),
        tasks: await Promise.all(workflow.tasks.map(describeTask)),
      };
    },
    setStatus: async ({ workflowId, nodeId, status }) => {
      const { unblocked } = await mutate(workflowId, (workflow) =>
        setStatus(workflow, nodeId, status, { kind: "user", threadId: null }, new Date().toISOString()),
      );
      return { unblocked: unblocked.map((node) => node.id) };
    },
    remove: async ({ workflowId }) => {
      await deleteWorkflow(workflowId);
      return { ok: true as const };
    },
  });

  // --- CLI -----------------------------------------------------------------
  const actorOf = (ctx: { threadId?: string }): Actor => ({ kind: "agent", threadId: ctx.threadId ?? null });

  /** The workflow a command acts on: --workflow, else the only one the
   * thread sees. */
  async function resolveWorkflow(workflowOption: string | undefined, threadOption: string | undefined, ctx: { threadId?: string }) {
    if (workflowOption) return mustGet(workflowIdSchema.parse(workflowOption));
    const threadId = threadOption ?? ctx.threadId;
    if (!threadId) {
      throw new WorkflowError("pass --workflow outside a thread", "no_workflow", "Run `bb workflow-graph list --all` for ids.");
    }
    await refreshTaskThreads(0).catch(() => undefined);
    const visible = visibleTo(threadId);
    if (visible.length === 1) return visible[0]!.workflow;
    if (visible.length === 0) {
      throw new WorkflowError(
        "no workflow is linked to this thread or its tasks",
        "no_workflow",
        "Create one with `bb workflow-graph create`, or pass -w <id> (`bb workflow-graph list --all`).",
      );
    }
    throw new WorkflowError(
      `this thread sees ${visible.length} workflows: ${visible.map((item) => `${item.workflow.id} "${item.workflow.title}"`).join(", ")}`,
      "ambiguous_workflow",
      "Pass -w <id> after the command, e.g. `bb workflow-graph show -w <id>`.",
    );
  }

  /** Splits link targets into threads (thr_...) and task keys (ABC-12). */
  async function parseTargets(values: readonly string[]): Promise<Anchors> {
    const anchors: Anchors = { threads: [], tasks: [] };
    for (const value of values.map((item) => item.trim()).filter(Boolean)) {
      if (value.startsWith("thr_")) {
        threadIdSchema.parse(value);
        await bb.sdk.threads.get({ threadId: value }).catch(() => {
          throw new WorkflowError(`no thread ${value}`, "thread_not_found");
        });
        anchors.threads.push(value);
      } else if (TASK_KEY.test(value)) {
        anchors.tasks.push(await resolveTaskKey(value));
      } else {
        throw new WorkflowError(`"${value}" is neither a thread id (thr_...) nor a task key (ABC-12)`, "bad_target");
      }
    }
    return anchors;
  }

  function parseLinks(values: readonly string[]): Link[] {
    return values.map((value) => {
      const split = value.indexOf("=");
      const link = split > 0 ? { label: value.slice(0, split), url: value.slice(split + 1) } : { label: value, url: value };
      const parsed = linkSchema.safeParse(link);
      if (!parsed.success) throw new WorkflowError(`bad --link "${value}"`, "bad_link", "Use --link 'label=https://...' or a file path.");
      return parsed.data;
    });
  }

  function parseAfter(values: readonly string[]): string[] {
    const ids = values.map((value) => value.trim()).filter((value) => value !== "" && value !== "none");
    for (const id of ids) nodeIdSchema.parse(id);
    return ids;
  }

  /** Runs a command body and maps model errors to CLI errors. */
  async function guard(body: () => Promise<{ exitCode: number; stdout?: string }>) {
    try {
      return await body();
    } catch (error) {
      if (error instanceof WorkflowError) throw new PluginCliError(error.message, { code: error.code, hint: error.hint });
      if (error instanceof z.ZodError) {
        throw new PluginCliError(error.issues[0]?.message ?? "invalid value", { code: "invalid_value" });
      }
      throw error;
    }
  }

  const reply = (json: boolean, value: unknown, text: string) => ({
    exitCode: 0,
    stdout: json ? JSON.stringify(value) : text,
  });

  const context = {
    thread: { type: "string", placeholder: "thr_...", description: "Act as this thread when picking the workflow. Default: the thread you run in" },
    json: { type: "boolean", description: "Print JSON" },
  } as const;
  const target = {
    workflow: {
      type: "string",
      short: "w",
      placeholder: "wf-...",
      aliases: ["wf", "workflow-id"],
      description: "Workflow id (short: -w <id>). Default: the only workflow this thread sees",
    },
    ...context,
  } as const;
  const stepArg = [{ name: "step", description: "Step id, e.g. send-docs", required: true }] as const;
  const stepsArg = [
    { name: "steps", description: "One or more step ids, e.g. send-docs pay-fee (or comma-separated)", required: true, variadic: true },
  ] as const;
  const noteOptions = {
    note: { type: "string", aliases: ["message"], description: "What happened, in Markdown (kept on the step)" },
    link: {
      type: "string",
      repeatable: true,
      description: "Result link as 'label=https://...' or 'label=path/to/file', repeatable",
    },
  } as const;
  const fieldOptions = {
    title: { type: "string", description: "Short step title that starts with a verb (max 120 chars)" },
    after: {
      type: "string",
      repeatable: true,
      split: ",",
      aliases: ["deps", "depends-on"],
      description: "Steps that must be done first, comma-separated; 'none' for no dependencies",
    },
    desc: { type: "string", aliases: ["description"], description: "What to do and when it counts as done, in Markdown (max 4000 chars)" },
    owner: { type: "enum", values: OWNERS, description: "Who does the step: agent (default) or user" },
    due: { type: "string", description: "Deadline as ISO date or date-time, e.g. 2026-11-15; 'none' clears it" },
  } as const;

  function statusCommand(status: NodeStatus, summary: string, verb: string) {
    const waiting = status === "waiting";
    return cliCommand({
      summary,
      positionals: stepsArg,
      options: {
        ...noteOptions,
        ...(waiting ? { for: { type: "string", required: true, aliases: ["reason"], description: "What the step waits for" } } : {}),
        ...target,
      },
      run: ({ positionals, options }, ctx) =>
        guard(async () => {
          const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
          const ids = positionals.steps.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
          const change = await mutate(workflow.id, (latest) =>
            setStatuses(latest, ids, status, actorOf(ctx), new Date().toISOString(), {
              note: options.note,
              links: parseLinks(options.link),
              waitingFor: (options as { for?: string }).for,
            }),
          );
          const nodes = [...new Set(ids)].map((id) => findNode(change.workflow, id));
          return reply(
            options.json,
            {
              workflowId: workflow.id,
              ...(nodes.length === 1 ? { step: nodes[0] } : {}),
              steps: nodes,
              unblocked: change.unblocked.map((ready) => ready.id),
            },
            changeSummary(nodes.map((node) => `${verb} ${node.id}: ${node.title}`).join("\n"), change.unblocked, status === "done" ? change.openDeps : []) +
              `\n${headline(change.workflow)}`,
          );
        }),
    });
  }

  bb.cli.register(
    defineCli({
      name: "workflow-graph",
      summary: "Plan work as a graph of steps (a workflow) linked to threads and tasks, and track its progress",
      description:
        "A workflow is a plan with its own id (wf-...). It links to any number of threads and tasks; every thread of a linked task sees it. Commands act on the only workflow the current thread sees, or on the one you pass with --workflow <id> (short: -w <id>) after the command name, e.g. `bb workflow-graph show -w wf-k2p9qa`.",
      commands: {
        create: cliCommand({
          summary: "Create a workflow from a JSON plan, link it, and show it in the Workflow tab",
          options: {
            plan: {
              type: "string",
              required: true,
              stdin: true,
              description:
                'JSON plan: {"title","goal","nodes":[{"id","title","description","after":[ids],"owner":"agent|user","due"}]}. Multi-line: --plan "$(cat <<\'EOF\' ... EOF)"; --plan-stdin takes one line',
            },
            title: { type: "string", description: "Workflow title. Default: the plan's title, then the thread title" },
            goal: { type: "string", description: "One-sentence goal. Default: the plan's goal" },
            link: {
              type: "string",
              repeatable: true,
              split: ",",
              aliases: ["task", "tasks"],
              description: "Tasks (ABC-12) or threads (thr_...) to link, comma-separated. The current thread is linked too unless --no-thread",
            },
            "no-thread": { type: "boolean", description: "Do not link the current thread" },
            ...context,
          },
          run: ({ options }, ctx) =>
            guard(async () => {
              const plan = parsePlan(options.plan);
              const anchors = await parseTargets(options.link);
              const contextThread = options.thread ?? ctx.threadId;
              if (contextThread && !options["no-thread"]) anchors.threads.push(contextThread);
              const fallback = contextThread ? await threadName(contextThread) : "Workflow";
              const workflow = createWorkflow(
                freshId(),
                { ...plan, title: options.title ?? plan.title, goal: options.goal ?? plan.goal },
                fallback,
                anchors,
                actorOf(ctx),
                new Date().toISOString(),
              );
              await serialized(workflow.id, () => save(workflow));
              await offerToLinked(workflow);
              const names = await namesFor([workflow]);
              return reply(options.json, workflow, `${formatWorkflow(workflow, names, ctx.threadId ?? null)}\n\nCreated ${workflow.id}. Linked threads show it in their Workflow tab.`);
            }),
        }),
        list: cliCommand({
          summary: "List workflows: the ones this thread sees, a task's, or all",
          options: {
            all: { type: "boolean", description: "Every workflow" },
            task: { type: "string", placeholder: "ABC-12", description: "Workflows linked to this task" },
            ...context,
          },
          constraints: [{ kind: "at-most-one", options: ["all", "task"] }],
          run: ({ options }, ctx) =>
            guard(async () => {
              const threadId = options.thread ?? ctx.threadId;
              let workflows: Workflow[];
              let scope: string;
              if (options.task) {
                const task = await resolveTaskKey(options.task);
                workflows = [...store.values()].filter((workflow) => workflow.tasks.some((ref) => ref.id === task.id));
                scope = `task ${task.key}`;
              } else if (options.all || !threadId) {
                workflows = [...store.values()];
                scope = "all";
              } else {
                await refreshTaskThreads(0).catch(() => undefined);
                workflows = visibleTo(threadId).map((item) => item.workflow);
                scope = "this thread";
              }
              workflows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
              const names = await namesFor(workflows);
              const text = workflows.length
                ? workflows.map((workflow) => `${headline(workflow)}\n    ${anchorsLine(workflow, names, threadId ?? null)}`).join("\n")
                : `No workflows (${scope}).`;
              return reply(
                options.json,
                workflows.map((workflow) => ({ id: workflow.id, title: workflow.title, ...counts(workflow), threads: workflow.threads, tasks: workflow.tasks, updatedAt: workflow.updatedAt })),
                text,
              );
            }),
        }),
        show: cliCommand({
          summary: "Print a workflow, or one step in full",
          positionals: [{ name: "step", description: "Step id to show in full" }],
          options: { detail: { type: "boolean", aliases: ["full", "verbose"], description: "Include descriptions, notes and links" }, ...target },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const names = await namesFor([workflow]);
              if (positionals.step) {
                const node = findNode(workflow, positionals.step);
                return reply(options.json, node, formatNode(workflow, node, names, ctx.threadId ?? null));
              }
              return reply(options.json, workflow, formatWorkflow(workflow, names, ctx.threadId ?? null, options.detail));
            }),
        }),
        link: cliCommand({
          summary: "Link a workflow to tasks (ABC-12) or threads (thr_...)",
          positionals: [{ name: "targets", description: "Task keys or thread ids", required: true, variadic: true }],
          options: target,
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const anchors = await parseTargets(positionals.targets.flatMap((value) => value.split(",")));
              const { workflow: linked } = await mutate(workflow.id, (latest) => ({
                workflow: linkAnchors(latest, anchors, actorOf(ctx), new Date().toISOString()),
              }));
              await offerToLinked(linked);
              const names = await namesFor([linked]);
              return reply(options.json, linked, `${headline(linked)}\n${anchorsLine(linked, names, ctx.threadId ?? null)}`);
            }),
        }),
        unlink: cliCommand({
          summary: "Remove links to tasks or threads (the workflow itself stays)",
          positionals: [{ name: "targets", description: "Task keys or thread ids", required: true, variadic: true }],
          options: target,
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const values = positionals.targets.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
              const taskIds = values
                .filter((value) => !value.startsWith("thr_"))
                .map((key) => {
                  const ref = workflow.tasks.find((task) => task.key.toUpperCase() === key.toUpperCase());
                  if (!ref) throw new WorkflowError(`${workflow.id} is not linked to ${key}`, "not_linked");
                  return ref.id;
                });
              const threads = values.filter((value) => value.startsWith("thr_"));
              const before = await linkedThreads(workflow);
              const { workflow: unlinked } = await mutate(workflow.id, (latest) => ({
                workflow: unlinkAnchors(latest, { threads, taskIds }, actorOf(ctx), new Date().toISOString()),
              }));
              await closeEmptyTabs(before);
              const names = await namesFor([unlinked]);
              return reply(options.json, unlinked, `${headline(unlinked)}\n${anchorsLine(unlinked, names, ctx.threadId ?? null)}`);
            }),
        }),
        rename: cliCommand({
          summary: "Change a workflow's title or goal",
          options: { title: { type: "string", description: "New title" }, goal: { type: "string", description: "New goal" }, ...target },
          constraints: [{ kind: "at-least-one", options: ["title", "goal"] }],
          run: ({ options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const { workflow: renamed } = await mutate(workflow.id, (latest) => ({
                workflow: setMeta(latest, { title: options.title, goal: options.goal }, actorOf(ctx), new Date().toISOString()),
              }));
              return reply(options.json, renamed, headline(renamed));
            }),
        }),
        add: cliCommand({
          summary: "Add a step",
          positionals: stepArg,
          options: {
            ...fieldOptions,
            title: { ...fieldOptions.title, required: true },
            before: { type: "string", repeatable: true, split: ",", description: "Existing steps that must wait for the new one, comma-separated" },
            ...target,
          },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const { workflow: updated } = await mutate(workflow.id, (latest) => ({
                workflow: addNode(
                  latest,
                  positionals.step,
                  {
                    title: options.title,
                    description: options.desc,
                    after: parseAfter(options.after),
                    before: parseAfter(options.before),
                    owner: options.owner,
                    due: options.due,
                  },
                  actorOf(ctx),
                  new Date().toISOString(),
                ),
              }));
              const node = findNode(updated, positionals.step);
              return reply(options.json, node, `Added ${node.id}: ${node.title}\n${headline(updated)}`);
            }),
        }),
        edit: cliCommand({
          summary: "Change a step's title, description, dependencies, owner or due date",
          positionals: stepArg,
          options: { ...fieldOptions, ...target },
          constraints: [{ kind: "at-least-one", options: ["title", "after", "desc", "owner", "due"] }],
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const { workflow: updated } = await mutate(workflow.id, (latest) => ({
                workflow: editNode(
                  latest,
                  positionals.step,
                  {
                    title: options.title,
                    description: options.desc,
                    after: options.after.length ? parseAfter(options.after) : undefined,
                    owner: options.owner,
                    due: options.due,
                  },
                  actorOf(ctx),
                  new Date().toISOString(),
                ),
              }));
              const node = findNode(updated, positionals.step);
              const names = await namesFor([updated]);
              return reply(options.json, node, `Edited ${node.id}\n${formatNode(updated, node, names, ctx.threadId ?? null)}`);
            }),
        }),
        remove: cliCommand({
          summary: "Remove a step; the steps after it inherit its dependencies",
          positionals: stepArg,
          options: target,
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const { workflow: updated } = await mutate(workflow.id, (latest) => ({
                workflow: removeNode(latest, positionals.step, actorOf(ctx), new Date().toISOString()),
              }));
              return reply(options.json, updated, `Removed ${positionals.step}\n${headline(updated)}`);
            }),
        }),
        start: statusCommand("in_progress", "Take one or more steps: mark them in progress by this thread", "Started"),
        done: statusCommand("done", "Mark one or more steps done; prints the steps that became ready", "Done"),
        wait: statusCommand("waiting", "Mark steps as waiting for something outside (a reply, a date); no automatic checks", "Waiting"),
        skip: statusCommand("skipped", "Skip one or more steps; they unblock the steps after them like done", "Skipped"),
        fail: statusCommand("failed", "Mark one or more steps failed (they block the steps after them)", "Failed"),
        reopen: statusCommand("todo", "Set one or more steps back to todo and free them", "Reopened"),
        note: cliCommand({
          summary: "Add a note or result links to a step without changing its status",
          positionals: [...stepArg, { name: "text", description: "Note text in Markdown", required: true, variadic: true }],
          options: { link: noteOptions.link, ...target },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              const { workflow: updated } = await mutate(workflow.id, (latest) => ({
                workflow: addNote(latest, positionals.step, positionals.text.join(" "), parseLinks(options.link), actorOf(ctx), new Date().toISOString()),
              }));
              return reply(options.json, findNode(updated, positionals.step), `Noted on ${positionals.step}.`);
            }),
        }),
        open: cliCommand({
          summary: "Open the Workflow tab in the current thread's right panel",
          options: context,
          run: ({ options }, ctx) =>
            guard(async () => {
              const threadId = options.thread ?? ctx.threadId;
              if (!threadId) throw new WorkflowError("run this inside a thread or pass --thread", "no_thread");
              const opened = await ensureTab(threadId);
              return reply(options.json, { opened }, opened ? "Opened the Workflow tab." : "The Workflow tab is open.");
            }),
        }),
        delete: cliCommand({
          summary: "Delete a workflow",
          options: { yes: { type: "boolean", description: "Confirm the deletion" }, ...target },
          run: ({ options }, ctx) =>
            guard(async () => {
              const workflow = await resolveWorkflow(options.workflow, options.thread, ctx);
              if (!options.yes) throw new WorkflowError(`deleting ${workflow.id} needs --yes`, "confirm", "Run again with --yes.");
              await deleteWorkflow(workflow.id);
              return reply(options.json, { ok: true }, `Deleted ${workflow.id} "${workflow.title}".`);
            }),
        }),
      },
    }),
  );

  bb.log.info(`loaded ${store.size} workflow(s)`);
}
