import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type {
  Attachment,
  Comment,
  Preset,
  Project,
  Task,
  TasksStore,
  TaskThread,
  TaskThreadLiveStatus,
  TaskThreadRole,
} from "../db";
import {
  publishCommentsChanged,
  publishTasksChanged,
  type TasksApiStore,
} from "../api";
import {
  presetPermissionModeSchema,
  presetReasoningLevelSchema,
  presetServiceTierSchema,
  type ThreadsChangedEvent,
} from "../shared/contract";
import { taskPromptText, withPluginMentionFallback } from "../mentions/prompt";
import { errorMessage } from "../shared/errors";
import { truncateToWidth } from "../shared/text-measure";
import { delegationRpcContract } from "./contract";
import { taskWorkflowBrief } from "./workflows";

const MAX_DELEGATED_THREAD_TITLE_WIDTH = 120;
const SYSTEM_AUTHOR_NAME = "Tasks";
const MANUAL_PRESET_NAME = "Attached";

const presetExecutionSchema = z
  .object({
    providerId: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningLevel: presetReasoningLevelSchema,
    serviceTier: presetServiceTierSchema.nullable(),
    permissionMode: presetPermissionModeSchema,
  })
  .strict();

type DelegationErrorCode = "project_not_linked" | "spawn_target_invalid";

class DelegationError extends Error {
  constructor(
    readonly code: DelegationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DelegationError";
  }
}

interface SeedPromptInput {
  task: Task;
  project: Project;
  subtasks: readonly Task[];
  attachments: readonly Pick<Attachment, "id" | "fileName">[];
  recentComments: readonly Comment[];
  presetInstructions: string;
  extraInstructions?: string;
  role?: TaskThreadRole;
  /** workflow-graph's Workflows section, when the task has a workflow. */
  workflows?: string | null;
}

function markdownSection(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
}

function formatSubtasks(subtasks: readonly Task[]): string {
  if (subtasks.length === 0) return "None.";
  return subtasks
    .map((subtask) => `- ${subtask.key} · ${subtask.title} (${subtask.status})`)
    .join("\n");
}

function formatAttachments(
  attachments: readonly Pick<Attachment, "id" | "fileName">[],
): string {
  if (attachments.length === 0) return "None.";
  return attachments
    .map(
      (attachment) =>
        `- ${attachment.fileName} · ${attachment.id}\n` +
        `  Fetch with: bb tasks attachment get ${attachment.id} --out <path>`,
    )
    .join("\n");
}

function formatComments(comments: readonly Comment[]): string {
  if (comments.length === 0) return "None.";
  return comments
    .map(
      (comment) =>
        `### ${comment.authorName} · ${comment.kind} · ${comment.createdAt}\n\n${comment.body}`,
    )
    .join("\n\n");
}

function workerContract(taskKey: string, hasWorkflows: boolean): string {
  return (
    `You are working on task ${taskKey}. Use the bb tasks CLI: comment substantive updates (bb tasks comment ${taskKey} --body ...), attach result artifacts, set status when done (bb tasks update ${taskKey} --status in_review) or explain blockage in a comment. Your thread is already attached to the task.` +
    (hasWorkflows
      ? " Keep the task's workflow in step with your work for as long as you work on the task (see Workflows): check it against every new request, and update it before you report back."
      : "")
  );
}

function coreContract(taskKey: string): string {
  return [
    `You are the core thread of task ${taskKey}. You own the task record, not one piece of the implementation:`,
    `- Keep the task description clear and current: bb tasks update ${taskKey} --description-file <path>.`,
    `- Orchestrate worker threads: dispatch with bb tasks dispatch ${taskKey} --preset <name> --instructions "...", follow them with bb tasks threads ${taskKey} and bb thread show/wait, and review what they deliver.`,
    `- Write the report: comment progress and the final outcome (bb tasks comment ${taskKey} --body ...), attach artifacts, and set the status (bb tasks update ${taskKey} --status ...).`,
    "This thread is hidden from the project sidebar and is opened from the task page. It is a normal thread: you have the project files, skills, and tools. You can also do small pieces of work yourself.",
    `- Own the task's plan when it has a workflow (see Workflows): keep it current, and tell each worker which part of the plan its request covers. To plan a task without one, use bb workflow-graph create --task ${taskKey} when the user asks for a plan.`,
    "Start by reading the task. Reply with a short summary and a proposed plan. Do not dispatch workers or change the task until the user asks.",
  ].join("\n");
}

export function buildSeedPrompt(input: SeedPromptInput): string {
  const sections = [
    `# ${input.task.key} · ${input.task.title}`,
    markdownSection(
      "Description",
      input.task.description.trim() || "No description provided.",
    ),
    markdownSection(
      "Project context",
      `- Name: ${input.project.name}\n- Linked bb project: ${input.project.linkedBbProjectId ?? "Not linked"}`,
    ),
    markdownSection("Sub-tasks", formatSubtasks(input.subtasks)),
    markdownSection("Attachments", formatAttachments(input.attachments)),
    markdownSection("Recent comments", formatComments(input.recentComments)),
    ...(input.workflows ? [markdownSection("Workflows", input.workflows)] : []),
    input.role === "core"
      ? markdownSection("Core thread role", coreContract(input.task.key))
      : markdownSection(
          "Report-back contract",
          workerContract(input.task.key, Boolean(input.workflows)),
        ),
  ];

  if (input.presetInstructions.trim()) {
    sections.push(
      markdownSection("Preset instructions", input.presetInstructions.trim()),
    );
  }
  if (input.extraInstructions?.trim()) {
    sections.push(
      markdownSection(
        "Additional instructions",
        input.extraInstructions.trim(),
      ),
    );
  }

  return `${sections.join("\n\n")}\n`;
}

function delegatedThreadTitle(task: Task): string {
  return truncateToWidth(
    `${task.key} · ${task.title}`,
    MAX_DELEGATED_THREAD_TITLE_WIDTH,
  );
}

function coreThreadTitle(task: Task): string {
  return truncateToWidth(
    `${task.key} · Core · ${task.title}`,
    MAX_DELEGATED_THREAD_TITLE_WIDTH,
  );
}

function requireTask(store: TasksStore, taskId: string): Task {
  const task = store.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task;
}

function requireProject(store: TasksStore, projectId: string): Project {
  const project = store.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return project;
}

function requirePreset(store: TasksStore, presetId: string): Preset {
  const preset = store.getPreset(presetId);
  if (!preset) throw new Error(`Preset not found: ${presetId}`);
  return preset;
}

function requireLinkedBbProject(project: Project): string {
  if (project.linkedBbProjectId) return project.linkedBbProjectId;
  throw new DelegationError(
    "project_not_linked",
    `Task project "${project.name}" is not linked to a bb project`,
  );
}

function collectAttachments(
  store: TasksStore,
  taskId: string,
  comments: readonly Comment[],
): Attachment[] {
  const attachments = new Map<string, Attachment>();
  for (const attachment of store.listAttachmentsForTask(taskId)) {
    attachments.set(attachment.id, attachment);
  }
  for (const comment of comments) {
    for (const attachment of store.listAttachmentsForComment(comment.id)) {
      attachments.set(attachment.id, attachment);
    }
  }
  return [...attachments.values()];
}

type SpawnEnvironment = Parameters<
  BbPluginApi["sdk"]["threads"]["spawn"]
>[0]["environment"];

// A preset without a machine runs on the machine that holds the project's
// default checkout.
async function projectMachineId(
  bb: BbPluginApi,
  bbProjectId: string,
): Promise<string | null> {
  const project = await bb.sdk.projects.get({ projectId: bbProjectId });
  const source =
    project.sources.find((entry) => entry.isDefault) ?? project.sources[0];
  return source?.hostId ?? null;
}

async function presetSpawnEnvironment(
  bb: BbPluginApi,
  preset: Preset,
  bbProjectId: string,
): Promise<SpawnEnvironment> {
  const machineId =
    preset.machineId ?? (await projectMachineId(bb, bbProjectId));
  const { primaryHostId } = await bb.sdk.system.config();
  const hostId = machineId ?? primaryHostId;
  // bb resolves its project default on the primary machine only.
  if (preset.environmentKind === "project-default" && hostId === primaryHostId) {
    return { type: "project-default" };
  }
  if (hostId === null) {
    throw new DelegationError(
      "spawn_target_invalid",
      "Could not start the thread because BB has no default machine",
    );
  }
  return {
    type: "host",
    hostId,
    workspace: {
      type: "managed-worktree",
      baseBranch:
        preset.baseBranch === null
          ? { kind: "default" }
          : { kind: "named", name: preset.baseBranch },
    },
  };
}

function isBbHttpError(
  error: unknown,
): error is Error & { code: string | null; status: number } {
  return (
    error instanceof Error &&
    "code" in error &&
    (typeof error.code === "string" || error.code === null) &&
    "status" in error &&
    typeof error.status === "number"
  );
}

const SPAWN_TARGET_ERROR_CODES = new Set([
  "host_not_found",
  "host_unavailable",
  "invalid_request",
  "project_unavailable",
  "unsupported_host",
  "workspace_unavailable",
]);

function mapSpawnTargetError(error: unknown, preset: Preset): never {
  if (
    isBbHttpError(error) &&
    error.code !== null &&
    SPAWN_TARGET_ERROR_CODES.has(error.code)
  ) {
    const machine = preset.machineId ?? "the project machine";
    const branch = preset.baseBranch ?? "the default branch";
    const detail = error.message.replace(/^HTTP \d+:\s*/u, "");
    throw new DelegationError(
      "spawn_target_invalid",
      `Could not start the thread on ${machine} from ${branch}: ${detail}`,
    );
  }
  throw error;
}

export function createSystemComment(
  store: TasksStore,
  input: {
    taskId: string;
    presetName: string;
    threadId: string;
    body: string;
  },
): void {
  store.createComment({
    taskId: input.taskId,
    kind: "system",
    authorName: SYSTEM_AUTHOR_NAME,
    presetName: input.presetName,
    threadId: input.threadId,
    body: input.body,
  });
}

export function publishThreadsChanged(bb: BbPluginApi, taskId: string): void {
  const payload: ThreadsChangedEvent = { taskId };
  bb.realtime.publish("threads:changed", payload);
}

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

function taskThreadLiveStatus(thread: SdkThread): TaskThreadLiveStatus {
  if (thread.deletedAt != null) return "completed";
  switch (thread.status) {
    case "pending":
    case "starting":
      return "starting";
    case "active":
    case "stopping":
      return "working";
    case "idle":
      return "idle";
    case "error":
      return "failed";
  }
}

async function spawnTaskThread(
  bb: BbPluginApi,
  store: TasksApiStore,
  input: {
    task: Task;
    preset: Preset;
    title: string;
    role: TaskThreadRole;
    extraInstructions?: string;
  },
): Promise<{ id: string }> {
  const { task, preset } = input;
  const project = requireProject(store.tasks, task.projectId);
  const linkedBbProjectId = requireLinkedBbProject(project);
  const comments = store.tasks.listComments(task.id);
  const execution = presetExecutionSchema.parse({
    providerId: preset.providerId,
    model: preset.modelId,
    reasoningLevel: preset.reasoningLevel,
    serviceTier: preset.serviceTier,
    permissionMode: preset.permissionMode,
  });
  const prompt = buildSeedPrompt({
    task,
    project,
    workflows: await taskWorkflowBrief(bb, task.id),
    subtasks: store.tasks.listSubtasks(task.id),
    attachments: collectAttachments(store.tasks, task.id, comments),
    recentComments: comments.slice(-5),
    presetInstructions: preset.instructions,
    extraInstructions: input.extraInstructions,
    role: input.role,
  });

  // The core thread stays out of the project sidebar; the task page is its
  // only entry point.
  const environment = await presetSpawnEnvironment(
    bb,
    preset,
    linkedBbProjectId,
  );
  return withPluginMentionFallback(bb, (includePluginMentions) =>
    bb.sdk.threads.spawn({
      projectId: linkedBbProjectId,
      environment,
      providerId: execution.providerId,
      model: execution.model,
      reasoningLevel: execution.reasoningLevel,
      ...(execution.serviceTier === null
        ? {}
        : { serviceTier: execution.serviceTier }),
      permissionMode: execution.permissionMode,
      title: input.title,
      ...(input.role === "core" ? { visibility: "hidden" as const } : {}),
      input: [
        {
          type: "text",
          ...taskPromptText(bb, store.tasks, prompt, {
            taskKey: task.key,
            includePluginMentions,
          }),
        },
      ],
    }),
  ).catch((error: unknown) => mapSpawnTargetError(error, preset));
}

async function refreshLiveStatus(
  bb: BbPluginApi,
  store: TasksApiStore,
  taskThread: TaskThread,
): Promise<void> {
  try {
    const currentThread = await bb.sdk.threads.get({
      threadId: taskThread.threadId,
    });
    const currentLiveStatus = taskThreadLiveStatus(currentThread);
    if (currentLiveStatus !== taskThread.liveStatus) {
      store.tasks.updateTaskThreadStatus(taskThread.id, currentLiveStatus);
    }
  } catch (error) {
    bb.log.warn(
      `Could not read task thread ${taskThread.threadId} after attach: ${errorMessage(
        error,
      )}`,
    );
  }
}

export function handlers(
  bb: BbPluginApi,
  store: TasksApiStore,
): PluginRpcHandlers<typeof delegationRpcContract> {
  return {
    async delegate(input) {
      const task = requireTask(store.tasks, input.taskId);
      const preset = requirePreset(store.tasks, input.presetId);
      const title = delegatedThreadTitle(task);
      const thread = await spawnTaskThread(bb, store, {
        task,
        preset,
        title,
        role: "worker",
        extraInstructions: input.extraInstructions,
      });

      const taskThread = store.transaction(() => {
        const attached = store.tasks.upsertTaskThread({
          taskId: task.id,
          threadId: thread.id,
          presetName: preset.name,
          title,
          liveStatus: "starting",
        });

        if (task.status === "backlog" || task.status === "todo") {
          store.tasks.updateTask(task.id, { status: "in_progress" });
          createSystemComment(store.tasks, {
            taskId: task.id,
            presetName: preset.name,
            threadId: thread.id,
            body: `Status changed to In Progress · dispatched to ${preset.name}`,
          });
        }

        createSystemComment(store.tasks, {
          taskId: task.id,
          presetName: preset.name,
          threadId: thread.id,
          body: `Dispatched to ${preset.name}`,
        });
        return attached;
      });

      await refreshLiveStatus(bb, store, taskThread);

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      return { threadId: thread.id };
    },

    async startCoreThread(input) {
      const task = requireTask(store.tasks, input.taskId);
      const existing = store.tasks.getCoreTaskThread(task.id);
      if (existing) return { threadId: existing.threadId, created: false };
      if (input.presetId === undefined) {
        throw new Error(`${task.key} has no core thread; choose a preset`);
      }

      const preset = requirePreset(store.tasks, input.presetId);
      const title = coreThreadTitle(task);
      const thread = await spawnTaskThread(bb, store, {
        task,
        preset,
        title,
        role: "core",
      });

      const taskThread = store.transaction(() => {
        const attached = store.tasks.upsertTaskThread({
          taskId: task.id,
          threadId: thread.id,
          presetName: preset.name,
          title,
          liveStatus: "starting",
          role: "core",
        });
        createSystemComment(store.tasks, {
          taskId: task.id,
          presetName: preset.name,
          threadId: thread.id,
          body: `Core thread started with ${preset.name}`,
        });
        return attached;
      });

      await refreshLiveStatus(bb, store, taskThread);

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      return { threadId: thread.id, created: true };
    },

    async taskThreadsAttach(input) {
      const task = requireTask(store.tasks, input.taskId);
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      const title = truncateToWidth(
        thread.title ?? thread.titleFallback ?? delegatedThreadTitle(task),
        MAX_DELEGATED_THREAD_TITLE_WIDTH,
      );

      store.tasks.upsertTaskThread({
        taskId: task.id,
        threadId: thread.id,
        presetName: MANUAL_PRESET_NAME,
        title,
        liveStatus: taskThreadLiveStatus(thread),
      });

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: thread.id };
    },

    async taskThreadsDetach(input) {
      const task = requireTask(store.tasks, input.taskId);
      const taskThread = store.tasks.getTaskThreadByThreadId(
        task.id,
        input.threadId,
      );
      if (!taskThread) {
        throw new Error(
          `Thread ${input.threadId} is not attached to ${task.key}`,
        );
      }
      store.tasks.deleteTaskThread(taskThread.id);

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: taskThread.threadId };
    },
  };
}

export function registerDelegation(
  bb: BbPluginApi,
  store: TasksApiStore,
): void {
  bb.rpc.register(delegationRpcContract, handlers(bb, store));
}
