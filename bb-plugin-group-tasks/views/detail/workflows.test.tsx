// @vitest-environment jsdom
import { cleanup, waitFor } from "@testing-library/react";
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

describe("task detail workflows", () => {
  it("lists the task's workflows with progress and a link to each", async () => {
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "task/TSK-7" },
      {
        rpc,
        sdk: {
          plugins: {
            callRpc: async (args: { outputSchema: { parse: (value: unknown) => unknown } }) =>
              args.outputSchema.parse({ workflows: [workflow] }),
          },
        } as never,
      },
    );

    const link = (await slot.findByRole("link", {
      name: "Open workflow Release plan",
    })) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(
      "/plugins/workflow-graph/workflows/wf-k2p9qa",
    );
    expect(link.textContent).toContain("3/5 done");
    expect(link.textContent).toContain("2 in progress");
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
