// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";

vi.mock("./terminal.js", () => ({
  ThreadTerminal: ({ terminalId }: { terminalId: string }) => (
    <div>terminal {terminalId}</div>
  ),
}));

const { ThreadWorkspace } = await import("./workspace.js");

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const THREAD_ID = "thr_worker000";

const environment = {
  id: "env_1",
  name: null,
  isWorktree: true,
  isGitRepo: true,
  path: "/work/bb-plugins",
  branchName: "bb/task-4",
  mergeBaseBranch: "origin/main",
  hostId: "host_1",
  projectId: "proj_1",
};

const NATIVE_TABS = [
  { id: "thread-info:thread-info:none", kind: "thread-info" },
  { id: "git-diff:git-diff:none", kind: "git-diff" },
  { id: "new-tab:new-tab:none", kind: "new-tab" },
];

/** The thread's server-side tab list, as the thread page keeps it. */
function tabStore(initial: unknown[] = NATIVE_TABS) {
  const state = { revision: 1, tabs: [...initial] };
  const updates: unknown[][] = [];
  return {
    state,
    updates,
    area: {
      get: async () => ({ revision: state.revision, tabs: [...state.tabs] }),
      update: async ({
        expectedRevision,
        tabs,
      }: {
        expectedRevision: number;
        tabs: unknown[];
      }) => {
        if (expectedRevision !== state.revision) throw new Error("conflict");
        state.revision += 1;
        state.tabs = [...tabs];
        updates.push(tabs);
        return { revision: state.revision, tabs: state.tabs };
      },
    },
  };
}

function sdk(store = tabStore(), plugins: string[] = []) {
  return {
    threads: {
      get: async () => ({
        id: THREAD_ID,
        environmentId: "env_1",
        projectId: "proj_1",
        parentThreadId: null,
      }),
      tabs: store.area,
    },
    projects: { get: async () => ({ id: "proj_1", name: "bb-plugins" }) },
    plugins: {
      list: async () => ({
        plugins: plugins.map((id) => ({ id, enabled: true, status: "running" })),
      }),
      callRpc: async ({ outputSchema }: { outputSchema: { parse: (value: unknown) => unknown } }) =>
        outputSchema.parse({ workflows: [] }),
    },
    environments: {
      get: async () => environment,
      status: async () => ({
        outcome: "available",
        workspace: {
          workingTree: { files: [] },
          mergeBase: {
            aheadCount: 0,
            behindCount: 0,
            mergeBaseBranch: "origin/main",
          },
        },
      }),
      diffFiles: async () => ({
        outcome: "available",
        files: [
          {
            path: "views/detail/index.tsx",
            previousPath: null,
            changeKind: "modified",
            additions: 3,
            deletions: 1,
            binary: false,
            loadMode: "auto",
            origin: "tracked",
          },
        ],
        initialPatches: [
          { path: "views/detail/index.tsx", patch: "@@ -1 +1 @@\n-a\n+b\n", truncated: false },
        ],
        mergeBaseRef: null,
        shortstat: "1 file changed, 3 insertions(+), 1 deletion(-)",
        truncated: false,
      }),
    },
    terminals: {
      list: async () => ({ sessions: [] }),
      create: async () => ({ id: "term_1", title: "zsh" }),
    },
  } as never;
}

const registration = {
  component: () => <ThreadWorkspace threadId={THREAD_ID} />,
};

const strip = (slot: ReturnType<typeof renderSlot>) =>
  within(slot.getByRole("tablist", { name: "Thread tools" }));

async function openPlus(slot: ReturnType<typeof renderSlot>) {
  fireEvent.pointerDown(slot.getByRole("button", { name: "New tool tab" }), {
    button: 0,
    ctrlKey: false,
  });
  await slot.findByRole("menu");
}

describe("thread workspace", () => {
  it("shows Chat, then the thread's own tabs from the server", async () => {
    const slot = renderSlot(registration, {}, { sdk: sdk() });
    expect(slot.getByText(/ThreadChat stub/)).toBeTruthy();
    await waitFor(() =>
      expect(strip(slot).getAllByRole("tab").map((tab) => tab.getAttribute("aria-label"))).toEqual([
        "Chat",
        "Info",
        "Changes",
      ]),
    );

    fireEvent.click(strip(slot).getByRole("tab", { name: "Info" }));
    expect(await slot.findByText("bb/task-4")).toBeTruthy();
    expect(slot.getByText("/work/bb-plugins")).toBeTruthy();
    expect(await slot.findByText("Up to date")).toBeTruthy();
  });

  it("lists changed files with their diffs", async () => {
    const slot = renderSlot(registration, {}, { sdk: sdk() });
    fireEvent.click(await strip(slot).findByRole("tab", { name: "Changes" }));
    expect(await slot.findByText("views/detail/index.tsx")).toBeTruthy();
    const diff = await slot.findByTestId("bb-diff");
    expect(diff.getAttribute("data-path")).toBe("views/detail/index.tsx");
  });

  it("adds a terminal to the thread's tabs, shared with the thread page", async () => {
    const store = tabStore();
    const slot = renderSlot(registration, {}, { sdk: sdk(store) });
    await strip(slot).findByRole("tab", { name: "Info" });
    await openPlus(slot);
    fireEvent.click(slot.getByRole("menuitem", { name: "New terminal" }));
    expect(await slot.findByText("terminal term_1")).toBeTruthy();
    expect(store.state.tabs).toContainEqual(
      expect.objectContaining({
        kind: "terminal",
        terminalId: "term_1",
        target: { kind: "thread", threadId: THREAD_ID },
      }),
    );

    fireEvent.click(strip(slot).getByRole("button", { name: "Close Terminal" }));
    await waitFor(() =>
      expect(store.state.tabs.some((tab) => (tab as { kind: string }).kind === "terminal")).toBe(false),
    );
    expect(strip(slot).getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true");
  });

  it("offers the panels of running plugins and opens them as plugin-panel tabs", async () => {
    const store = tabStore();
    const slot = renderSlot(registration, {}, { sdk: sdk(store, ["workflow-graph"]) });
    await strip(slot).findByRole("tab", { name: "Info" });
    await openPlus(slot);
    expect(await slot.findByRole("menuitem", { name: "Workflow" })).toBeTruthy();
    expect(slot.queryByRole("menuitem", { name: "Files" })).toBeNull();
    fireEvent.click(slot.getByRole("menuitem", { name: "Workflow" }));
    await waitFor(() =>
      expect(store.state.tabs).toContainEqual({
        id: "plugin-panel:workflow-graph%3Aworkflow%3A:none",
        kind: "plugin-panel",
        pluginId: "workflow-graph",
        actionId: "workflow",
        paramsJson: null,
        title: "Workflow",
      }),
    );
  });

  it("opens a tab it cannot draw beside the task", async () => {
    const store = tabStore([
      ...NATIVE_TABS,
      {
        id: "plugin-panel:other%3Apanel%3A:none",
        kind: "plugin-panel",
        pluginId: "other",
        actionId: "panel",
        paramsJson: null,
        title: "Other panel",
      },
    ]);
    const slot = renderSlot(registration, {}, { sdk: sdk(store) });
    fireEvent.click(await strip(slot).findByRole("tab", { name: "Other panel" }));
    expect(await slot.findByText(/shown only on the thread page/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Open beside" }));
    expect(slot.inspection.sidebarActionCalls).toContainEqual(
      expect.objectContaining({ method: "open", threadId: THREAD_ID, options: { split: true } }),
    );
  });
});
