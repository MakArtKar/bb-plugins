// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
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

function sdk(overrides: Record<string, unknown> = {}) {
  return {
    threads: {
      get: async () => ({
        id: THREAD_ID,
        environmentId: "env_1",
        projectId: "proj_1",
        parentThreadId: null,
      }),
    },
    projects: { get: async () => ({ id: "proj_1", name: "bb-plugins" }) },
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
    ...overrides,
  } as never;
}

const registration = {
  component: () => <ThreadWorkspace threadId={THREAD_ID} />,
};

describe("thread workspace", () => {
  it("starts on Chat and shows Info like the thread page", async () => {
    const slot = renderSlot(registration, {}, { sdk: sdk() });
    expect(slot.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true");
    expect(slot.getByText(/ThreadChat stub/)).toBeTruthy();

    fireEvent.click(slot.getByRole("tab", { name: "Info" }));
    expect(await slot.findByText("bb/task-4")).toBeTruthy();
    expect(slot.getByText("/work/bb-plugins")).toBeTruthy();
    expect(await slot.findByText("bb-plugins")).toBeTruthy();
    expect(slot.getByText("Worktree")).toBeTruthy();
    expect(await slot.findByText("Up to date")).toBeTruthy();
  });

  it("lists changed files with their diffs", async () => {
    const slot = renderSlot(registration, {}, { sdk: sdk() });
    fireEvent.click(slot.getByRole("tab", { name: "Changes" }));
    expect(await slot.findByText("views/detail/index.tsx")).toBeTruthy();
    expect(slot.getByText("+3")).toBeTruthy();
    const diff = await slot.findByTestId("bb-diff");
    expect(diff.getAttribute("data-path")).toBe("views/detail/index.tsx");
  });

  it("adds a terminal tab from the + menu and remembers it", async () => {
    const slot = renderSlot(registration, {}, { sdk: sdk() });
    fireEvent.pointerDown(slot.getByRole("button", { name: "New tool tab" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await slot.findByRole("menuitem", { name: "New terminal" }));
    expect(await slot.findByText("terminal term_1")).toBeTruthy();
    expect(slot.getByRole("tab", { name: "zsh" }).getAttribute("aria-selected")).toBe("true");
    slot.unmount();

    const again = renderSlot(registration, {}, { sdk: sdk() });
    await waitFor(() =>
      expect(again.getByText("terminal term_1")).toBeTruthy(),
    );
    fireEvent.click(again.getByRole("button", { name: "Close zsh" }));
    expect(again.queryByRole("tab", { name: "zsh" })).toBeNull();
    expect(again.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true");
  });
});
