import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createStore } from "../api";
import type { Comment, Project, Task } from "../db";
import { delegationRpcContract } from "./contract";
import { buildSeedPrompt, registerDelegation } from ".";

// The project's default checkout lives on the primary machine unless a test
// overrides it.
const PROJECT_MACHINE_SDK = {
  system: { config: async () => ({ primaryHostId: "host_primary" }) },
  projects: {
    get: async () => ({
      sources: [{ hostId: "host_primary", isDefault: true }],
    }),
  },
};

function createTestPreset(
  store: ReturnType<typeof createStore>,
  overrides: Partial<{
    environmentKind: "project-default" | "new-worktree";
    baseBranch: string | null;
    machineId: string | null;
  }> = {},
) {
  return store.tasks.createPreset({
    name: "Test worker",
    providerId: "claude-code",
    modelId: "claude-sonnet-5",
    reasoningLevel: "high",
    serviceTier: "fast",
    permissionMode: "full",
    environmentKind: overrides.environmentKind ?? "project-default",
    baseBranch: overrides.baseBranch ?? null,
    machineId: overrides.machineId ?? null,
    instructions: "",
    builtin: false,
  });
}

describe("task delegation", () => {
  it("spawns from a preset, attaches the thread, advances status, comments, and invalidates", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => ({ id: "thr_delegated" }),
          get: async () =>
            makeThreadResponse({ id: "thr_delegated", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Implement delegation",
      description: "Build the core agent loop.",
      status: "todo",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    const result = delegationRpcContract.delegate.output.parse(
      await harness.callRpc("delegate", {
        taskId: task.id,
        presetId: preset.id,
        extraInstructions: "Run the focused tests before reporting back.",
      }),
    );

    expect(result).toEqual({ threadId: "thr_delegated" });
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          projectId: "proj_bb",
          environment: { type: "project-default" },
          providerId: "claude-code",
          model: "claude-sonnet-5",
          reasoningLevel: "high",
          serviceTier: "fast",
          permissionMode: "full",
          title: "TASK-1 · Implement delegation",
          input: [
            {
              type: "text",
              text: expect.stringContaining(
                "Run the focused tests before reporting back.",
              ),
              mentions: [],
            },
          ],
          origin: "plugin",
          originPluginId: "tasks",
        }),
      ],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        taskId: task.id,
        threadId: "thr_delegated",
        presetName: "Test worker",
        title: "TASK-1 · Implement delegation",
        liveStatus: "starting",
      }),
    ]);
    expect(store.tasks.getTask(task.id)?.status).toBe("in_progress");
    expect(store.tasks.listComments(task.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "system",
          authorName: "Tasks",
          presetName: "Test worker",
          threadId: "thr_delegated",
          body: "Status changed to In Progress · dispatched to Test worker",
        }),
        expect.objectContaining({
          kind: "system",
          authorName: "Tasks",
          presetName: "Test worker",
          threadId: "thr_delegated",
          body: "Dispatched to Test worker",
        }),
      ]),
    );
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
      { channel: "comments:changed", payload: { taskId: task.id } },
    ]);

    await harness.dispose();
  });

  it("corrects the attached row when a delegated thread becomes active immediately", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => ({ id: "thr_fast" }),
          get: async () =>
            makeThreadResponse({ id: "thr_fast", status: "active" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Fast delegation",
      prefix: "FAST",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Transition during spawn",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_fast" }],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        threadId: "thr_fast",
        liveStatus: "working",
      }),
    ]);

    await harness.dispose();
  });

  it("bounds delegated thread titles by display width", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => ({ id: "thr_wide_title" }),
          get: async () =>
            makeThreadResponse({ id: "thr_wide_title", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "调".repeat(100),
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    const title = `TASK-1 · ${"调".repeat(55)}`;
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [expect.objectContaining({ title })],
    ]);

    await harness.dispose();
  });

  it("spawns a new worktree from the configured branch on the configured machine", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => ({ id: "thr_worktree" }),
          get: async () =>
            makeThreadResponse({ id: "thr_worktree", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Worktree delegation",
      prefix: "WT",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use a fresh checkout",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
      baseBranch: "release/next",
      machineId: "host_remote",
    });

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            type: "host",
            hostId: "host_remote",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "named", name: "release/next" },
            },
          },
        }),
      ],
    ]);
    expect(harness.sdk.callsTo("projects.get")).toEqual([]);

    await harness.dispose();
  });

  it("resolves the project machine and default branch for a worktree preset", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        projects: {
          get: async () => ({
            sources: [
              { hostId: "host_primary", isDefault: false },
              { hostId: "host_project", isDefault: true },
            ],
          }),
        },
        threads: {
          spawn: async () => ({ id: "thr_default_worktree" }),
          get: async () =>
            makeThreadResponse({
              id: "thr_default_worktree",
              status: "starting",
            }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Default worktree target",
      prefix: "DWT",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use default worktree target",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
    });

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("projects.get")).toEqual([
      [{ projectId: "proj_demo" }],
    ]);
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            type: "host",
            hostId: "host_project",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "default" },
            },
          },
        }),
      ],
    ]);

    await harness.dispose();
  });

  it("starts project-default presets on the project machine when it is not the primary one", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        projects: {
          get: async () => ({
            sources: [{ hostId: "host_mac", isDefault: true }],
          }),
        },
        threads: {
          spawn: async () => ({ id: "thr_core_mac" }),
          get: async () =>
            makeThreadResponse({ id: "thr_core_mac", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Mac only",
      prefix: "MAC",
      color: "blue",
      linkedBbProjectId: "proj_mac",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Run where the project lives",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("startCoreThread", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            type: "host",
            hostId: "host_mac",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "default" },
            },
          },
          visibility: "hidden",
        }),
      ],
    ]);

    await harness.dispose();
  });

  it("sends description mentions as bb mentions and falls back when a plugin item cannot resolve", async () => {
    const resolveError = Object.assign(
      new Error("HTTP 422: Could not resolve @ENG-42"),
      { code: "plugin_mention_resolve_failed", status: 422 },
    );
    let spawnAttempts = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => {
            spawnAttempts += 1;
            if (spawnAttempts === 1) throw resolveError;
            return { id: "thr_mentions" };
          },
          get: async () =>
            makeThreadResponse({ id: "thr_mentions", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Mentions",
      prefix: "MEN",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const related = store.tasks.createTask({
      projectId: project.id,
      title: "Related work",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use mentions",
      description:
        "After [MEN-1](bbtask://MEN-1), read [Fix login](bbthread://thr_1) and [ENG-42](bbplugin://linear/issue%3AENG-42). Self: [MEN-2](bbtask://MEN-2).",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", { taskId: task.id, presetId: preset.id });

    const inputs = harness.sdk
      .callsTo("threads.spawn")
      .map(([args]) => (args as { input: unknown[] }).input[0]);
    expect(inputs).toHaveLength(2);
    const [withPlugins, withoutPlugins] = inputs as {
      text: string;
      mentions: { start: number; end: number; resource: unknown }[];
    }[];
    expect(withPlugins!.text).toContain(
      "After @MEN-1, read @thread:thr_1 and @ENG-42. Self: MEN-2.",
    );
    expect(
      withPlugins!.mentions.map((mention) => ({
        text: withPlugins!.text.slice(mention.start, mention.end),
        resource: mention.resource,
      })),
    ).toEqual([
      {
        text: "@MEN-1",
        resource: {
          kind: "plugin",
          label: "MEN-1",
          pluginId: "tasks",
          itemId: `task:${related.id}`,
        },
      },
      {
        text: "@thread:thr_1",
        resource: { kind: "thread", label: "Fix login", threadId: "thr_1" },
      },
      {
        text: "@ENG-42",
        resource: {
          kind: "plugin",
          label: "ENG-42",
          pluginId: "linear",
          itemId: "issue:ENG-42",
        },
      },
    ]);
    expect(withoutPlugins!.text).toContain(
      "After MEN-1, read @thread:thr_1 and @ENG-42. Self: MEN-2.",
    );
    expect(
      withoutPlugins!.mentions.map(
        (mention) => (mention.resource as { kind: string }).kind,
      ),
    ).toEqual(["thread"]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({ threadId: "thr_mentions" }),
    ]);

    await harness.dispose();
  });

  it("maps a rejected worktree target to a friendly typed delegation error", async () => {
    const spawnError = Object.assign(new Error("HTTP 404: Host not found"), {
      code: "host_not_found",
      status: 404,
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => {
            throw spawnError;
          },
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Invalid target",
      prefix: "BAD",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Reject bad machine",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
      baseBranch: "missing-branch",
      machineId: "host_missing",
    });

    await expect(
      harness.callRpc("delegate", {
        taskId: task.id,
        presetId: preset.id,
      }),
    ).rejects.toMatchObject({
      code: "handler_error",
      message:
        "Could not start the thread on host_missing from missing-branch: Host not found",
    });

    await harness.dispose();
  });

  it("self-attaches an existing thread through taskThreadsAttach", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          get: async () => ({
            id: "thr_existing",
            title: "𠮷".repeat(100),
            titleFallback: null,
            status: "active",
          }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Manual",
      prefix: "MAN",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Attach current worker",
    });
    registerDelegation(bb, store);

    await expect(
      harness.callRpc("taskThreadsAttach", {
        taskId: task.id,
        threadId: "thr_existing",
      }),
    ).resolves.toEqual({ threadId: "thr_existing" });
    expect(harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_existing" }],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        threadId: "thr_existing",
        presetName: "Attached",
        title: "𠮷".repeat(60),
        liveStatus: "working",
      }),
    ]);
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
    ]);

    await harness.dispose();
  });
});

describe("task thread detach", () => {
  it("detaches an attached thread through taskThreadsDetach and invalidates", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId}`,
            titleFallback: null,
            status: threadId === "thr_dead" ? "error" : "idle",
          }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Manual",
      prefix: "MAN",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Respawned work",
    });
    const otherTask = store.tasks.createTask({
      projectId: project.id,
      title: "Other work",
    });
    registerDelegation(bb, store);

    await harness.callRpc("taskThreadsAttach", {
      taskId: task.id,
      threadId: "thr_dead",
    });
    await harness.callRpc("taskThreadsAttach", {
      taskId: task.id,
      threadId: "thr_live",
    });
    await harness.callRpc("taskThreadsAttach", {
      taskId: otherTask.id,
      threadId: "thr_dead",
    });
    harness.realtimeSignals.length = 0;

    await expect(
      harness.callRpc("taskThreadsDetach", {
        taskId: task.id,
        threadId: "thr_dead",
      }),
    ).resolves.toEqual({ threadId: "thr_dead" });

    expect(
      store.tasks.listTaskThreads(task.id).map((thread) => thread.threadId),
    ).toEqual(["thr_live"]);
    expect(
      store.tasks
        .listTaskThreads(otherTask.id)
        .map((thread) => thread.threadId),
    ).toEqual(["thr_dead"]);
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
    ]);

    await expect(
      harness.callRpc("taskThreadsDetach", {
        taskId: task.id,
        threadId: "thr_dead",
      }),
    ).rejects.toThrow(`Thread thr_dead is not attached to ${task.key}`);

    await harness.dispose();
  });
});

describe("task workflows in the seed prompt", () => {
  function setupWorkflowTask(brief: string | null) {
    const host = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => ({ id: "thr_delegated" }),
          get: async () =>
            makeThreadResponse({ id: "thr_delegated", status: "starting" }),
        },
        plugins: {
          callRpc: async () => ({ text: brief }),
        },
      },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Ship the graph",
    });
    registerDelegation(host.bb, store);
    return { ...host, store, task, preset: createTestPreset(store) };
  }

  const spawnedText = (harness: { sdk: { callsTo: (name: string) => unknown[][] } }) =>
    (harness.sdk.callsTo("threads.spawn")[0]![0] as { input: { text: string }[] }).input[0]!.text;

  it("gives a worker workflow-graph's brief and asks it to keep the plan in step", async () => {
    const { harness, task, preset } = setupWorkflowTask("Plan of wf-abc123 and its rules.");
    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
      extraInstructions: "Fix the CLI flag and the help text.",
    });

    expect(harness.sdk.callsTo("plugins.callRpc")).toEqual([
      [
        expect.objectContaining({
          pluginId: "workflow-graph",
          method: "taskBrief",
          input: { taskId: task.id },
        }),
      ],
    ]);
    const text = spawnedText(harness);
    expect(text).toContain("## Workflows\n\nPlan of wf-abc123 and its rules.");
    expect(text).toContain("check it against every new request");
    // The request comes after the plan, so the worker reads both.
    expect(text.indexOf("## Workflows")).toBeLessThan(
      text.indexOf("## Additional instructions"),
    );
  });

  it("makes the core thread the owner of the plan", async () => {
    const { harness, store, task, preset } = setupWorkflowTask("Plan of wf-abc123.");
    await harness.callRpc("startCoreThread", { taskId: task.id, presetId: preset.id });
    const text = spawnedText(harness);
    expect(text).toContain("## Workflows\n\nPlan of wf-abc123.");
    expect(text).toContain("Own the task's plan when it has a workflow");
  });

  it("leaves the section out when the task has no workflow", async () => {
    const { harness, task, preset } = setupWorkflowTask(null);
    await harness.callRpc("delegate", { taskId: task.id, presetId: preset.id });
    const text = spawnedText(harness);
    expect(text).not.toContain("## Workflows");
    expect(text).not.toContain("check it against every new request");
  });
});

describe("delegation seed prompt", () => {
  it("captures task context and the complete report-back contract", () => {
    const project: Project = {
      id: "01J00000000000000000000001",
      name: "Tasks plugin",
      prefix: "TASK",
      nextTaskNumber: 4,
      color: "blue",
      folderId: null,
      linkedBbProjectId: "proj_tasks",
      createdAt: "2026-07-15T17:00:00.000Z",
    };
    const task: Task = {
      id: "01J00000000000000000000002",
      projectId: project.id,
      number: 1,
      key: "TASK-1",
      title: "Delegate work",
      description:
        "Implement **preset-driven** delegation.\n\nKeep the prompt useful.",
      status: "todo",
      priority: "high",
      dueDate: null,
      parentTaskId: null,
      position: 1_024,
      createdAt: "2026-07-15T17:01:00.000Z",
      updatedAt: "2026-07-15T17:01:00.000Z",
    };
    const subtask: Task = {
      ...task,
      id: "01J00000000000000000000003",
      number: 2,
      key: "TASK-2",
      title: "Add focused tests",
      status: "in_progress",
      parentTaskId: task.id,
    };
    const comments: Comment[] = [
      {
        id: "01J00000000000000000000004",
        taskId: task.id,
        kind: "user",
        authorName: "Sawyer",
        presetName: null,
        threadId: null,
        body: "Preserve the existing domain path.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:02:00.000Z",
      },
      {
        id: "01J00000000000000000000005",
        taskId: task.id,
        kind: "agent",
        authorName: "Worker",
        presetName: "Sonnet · high",
        threadId: "thr_prior",
        body: "The schema study is complete.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:03:00.000Z",
      },
    ];

    expect(
      buildSeedPrompt({
        task,
        project,
        subtasks: [subtask],
        attachments: [
          {
            id: "01J00000000000000000000006",
            fileName: "delegation-notes.md",
          },
        ],
        recentComments: comments,
        presetInstructions: "Prefer focused changes.",
        extraInstructions: "Run the backend gates.",
      }),
    ).toMatchInlineSnapshot(`
      "# TASK-1 · Delegate work

      ## Description

      Implement **preset-driven** delegation.

      Keep the prompt useful.

      ## Project context

      - Name: Tasks plugin
      - Linked bb project: proj_tasks

      ## Sub-tasks

      - TASK-2 · Add focused tests (in_progress)

      ## Attachments

      - delegation-notes.md · 01J00000000000000000000006
        Fetch with: bb tasks attachment get 01J00000000000000000000006 --out <path>

      ## Recent comments

      ### Sawyer · user · 2026-07-15T17:02:00.000Z

      Preserve the existing domain path.

      ### Worker · agent · 2026-07-15T17:03:00.000Z

      The schema study is complete.

      ## Report-back contract

      You are working on task TASK-1. Use the bb tasks CLI: comment substantive updates (bb tasks comment TASK-1 --body ...), attach result artifacts, set status when done (bb tasks update TASK-1 --status in_review) or explain blockage in a comment. Your thread is already attached to the task.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
  });

  it("starts one hidden core thread per task and reuses it", async () => {
    let spawned = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => ({ id: `thr_core${++spawned}` }),
          get: async () =>
            makeThreadResponse({ id: "thr_core1", status: "active" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Core thread",
      status: "todo",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, { environmentKind: "new-worktree" });

    const first = await harness.callRpc("startCoreThread", {
      taskId: task.id,
      presetId: preset.id,
    });
    const second = await harness.callRpc("startCoreThread", {
      taskId: task.id,
    });

    expect(first).toEqual({ threadId: "thr_core1", created: true });
    expect(second).toEqual({ threadId: "thr_core1", created: false });
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          projectId: "proj_bb",
          environment: {
            type: "host",
            hostId: "host_primary",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "default" },
            },
          },
          visibility: "hidden",
          title: "TASK-1 · Core · Core thread",
          input: [
            expect.objectContaining({
              text: expect.stringContaining("You are the core thread of task TASK-1"),
            }),
          ],
        }),
      ],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        threadId: "thr_core1",
        role: "core",
        liveStatus: "working",
      }),
    ]);
    expect(store.tasks.getTask(task.id)?.status).toBe("todo");

    await harness.dispose();
  });

  it("keeps the core role when the core thread is re-attached", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PROJECT_MACHINE_SDK,
        threads: {
          spawn: async () => ({ id: "thr_core" }),
          get: async () =>
            makeThreadResponse({ id: "thr_core", status: "idle" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Core thread",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("startCoreThread", {
      taskId: task.id,
      presetId: preset.id,
    });
    await harness.callRpc("taskThreadsAttach", {
      taskId: task.id,
      threadId: "thr_core",
    });

    expect(store.tasks.getCoreTaskThread(task.id)).toEqual(
      expect.objectContaining({ threadId: "thr_core", role: "core" }),
    );

    await harness.dispose();
  });

  it("asks for a preset when the task has no core thread", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Core thread",
    });
    registerDelegation(bb, store);

    await expect(
      harness.callRpc("startCoreThread", { taskId: task.id }),
    ).rejects.toThrow("has no core thread");

    await harness.dispose();
  });
});
