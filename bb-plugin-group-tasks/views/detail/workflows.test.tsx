// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";

if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

// The workflow graph measures its width.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const app = await loadPluginApp(() => import("../../app"));

afterEach(cleanup);

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK_ID = "01HZZZZZZZZZZZZZZZZZZZZZT7";

const task = makeTask({
  id: TASK_ID,
  projectId: PROJECT_ID,
  number: 7,
  key: "TSK-7",
  title: "Plan the release",
  position: 1,
});

const rpc = {
  listProjects: () => ({ projects: [] }),
  listFolders: () => ({ folders: [] }),
  listPresets: () => ({ presets: [] }),
  sidebarSummary: () => ({ projects: [] }),
  getTaskByKey: () => ({ task }),
  listTasks: (input: unknown) =>
    input !== null && rpcInput(input).parentTaskId
      ? { tasks: [] }
      : { tasks: [task] },
  listLabels: () => ({ labels: [] }),
  listAttachments: () => ({ attachments: [] }),
  listTaskThreads: () => ({ taskThreads: [] }),
  listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
  listComments: () => ({ comments: [] }),
  listBbProjects: () => ({ bbProjects: [] }),
};

const workflow = {
  id: "wf-k2p9qa",
  title: "Release plan",
  goal: "Ship it",
  counts: { total: 5, closed: 3, ready: 0, inProgress: 2, waiting: 0, failed: 0 },
  threads: [],
  tasks: [],
  via: [],
  updatedAt: "2026-10-11T00:00:00.000Z",
};

const detail = {
  workflow: {
    id: "wf-k2p9qa",
    title: "Release plan",
    goal: "Ship it",
    nodes: [
      { id: "build", title: "Build the release", description: "", deps: [], owner: "agent", due: null, status: "done", threadId: null, waitingFor: null, notes: [], links: [] },
      { id: "announce", title: "Announce it", description: "", deps: ["build"], owner: "user", due: null, status: "todo", threadId: null, waitingFor: null, notes: [], links: [] },
    ],
    threads: [],
    tasks: [{ id: TASK_ID, key: "TSK-7" }],
    history: [],
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
  },
  threads: [],
  tasks: [{ id: TASK_ID, key: "TSK-7", title: "Plan the release", status: "todo" }],
};

type CallRpcArgs = {
  method: string;
  input: unknown;
  outputSchema: { parse: (value: unknown) => unknown };
};

/** workflow-graph's RPC as the task page sees it through useSdk(). */
const workflowGraph = {
  plugins: {
    callRpc: async ({ method, outputSchema }: CallRpcArgs) => {
      if (method === "listForTask") return outputSchema.parse({ workflows: [workflow] });
      if (method === "get") return outputSchema.parse(detail);
      throw new Error(`unexpected ${method}`);
    },
  },
} as never;

describe("task detail workflows", () => {
  it("opens a workflow's graph in the panel beside the task", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-7" },
      { rpc, sdk: workflowGraph },
    );

    const card = await slot.findByRole("button", {
      name: "Open workflow Release plan",
    });
    expect(card.textContent).toContain("3/5 done");
    expect(card.textContent).toContain("2 in progress");
    expect(slot.sdkCalls).toContainEqual(
      expect.objectContaining({
        method: "plugins.callRpc",
        args: [
          expect.objectContaining({
            pluginId: "workflow-graph",
            method: "listForTask",
            input: { taskId: TASK_ID },
          }),
        ],
      }),
    );

    fireEvent.click(card);
    await slot.findByRole("button", { name: /^Announce it/ });
    expect(slot.getByRole("button", { name: "Build the release" })).toBeTruthy();
    expect(
      (slot.getByRole("link", { name: "Open workflow as a page" }) as HTMLAnchorElement).getAttribute("href"),
    ).toBe("/plugins/workflow-graph/workflows/wf-k2p9qa");
    expect(slot.navigateCalls).toEqual([]);

    fireEvent.click(slot.getByRole("button", { name: "Close workflow panel" }));
    await waitFor(() =>
      expect(slot.queryByRole("button", { name: /^Announce it/ })).toBeNull(),
    );
  });

  it("links to the Workflows page where the task has no side panel", async () => {
    const slot = renderSlot(
      app.threadPanelActions[0]!,
      { threadId: "thr_1", params: { taskKey: "TSK-7" } },
      { rpc, sdk: workflowGraph },
    );

    const link = (await slot.findByRole("link", {
      name: "Open workflow Release plan",
    })) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(
      "/plugins/workflow-graph/workflows/wf-k2p9qa",
    );
  });

  it("hides the section when workflow-graph is unavailable", async () => {
    let asked = false;
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-7" },
      {
        rpc,
        sdk: {
          plugins: {
            callRpc: async () => {
              asked = true;
              throw new Error("plugin workflow-graph is not running");
            },
          },
        } as never,
      },
    );

    await slot.findByText("Plan the release");
    await waitFor(() => expect(asked).toBe(true));
    expect(slot.queryByText("Workflows")).toBeNull();
  });
});
