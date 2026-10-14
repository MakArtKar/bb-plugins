import { describe, expect, it, vi } from "vitest";
import type { PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import type { ThreadGroup } from "../../shared/groups.js";

installTestPluginRuntime();
const { moveToGroupThreadAction } = await import(
  "./moveToGroupThreadAction.js"
);

const GROUPS: ThreadGroup[] = [
  { id: "ml", name: "ML research", icon: "flask" },
  { id: "docs", name: "Docs", icon: "file-text" },
];

function makeTarget(
  overrides: Partial<PluginThreadActionTarget> = {},
): PluginThreadActionTarget {
  return {
    id: "thr_loose",
    projectId: "proj_personal",
    parentThreadId: null,
    archivedAt: null,
    pinnedAt: null,
    sectionId: null,
    isUnread: false,
    status: "idle",
    environment: null,
    ...overrides,
  };
}

function evaluate(
  thread: PluginThreadActionTarget,
  {
    groups = GROUPS,
    assignments = {},
  }: { groups?: ThreadGroup[]; assignments?: Record<string, string> } = {},
) {
  const assign = vi.fn();
  const action = moveToGroupThreadAction.item({
    thread,
    data: {
      groups,
      assignments,
      personalProjectIds: new Set(["proj_personal"]),
      assign,
    },
    sdk: {} as never,
    navigate: {} as never,
  });
  return { action, assign };
}

describe("moveToGroupThreadAction", () => {
  it("offers every group and No group for a loose root thread", () => {
    const { action } = evaluate(makeTarget(), {
      assignments: { "thread:thr_loose": "docs" },
    });
    expect(action?.detail).toBe("Docs");
    expect(action?.choices?.items).toEqual([
      { id: "ml", label: "ML research", selected: false, disabled: false },
      { id: "docs", label: "Docs", selected: true, disabled: true },
      {
        id: "__none__",
        label: "No group",
        icon: "CircleX",
        selected: false,
        disabled: false,
      },
    ]);
  });

  it("files the thread under the picked group or clears it", () => {
    const { action, assign } = evaluate(makeTarget());
    void action?.run({ value: "ml", requestRename: vi.fn() });
    void action?.run({ value: "__none__", requestRename: vi.fn() });
    expect(assign.mock.calls).toEqual([
      ["thread:thr_loose", "ml"],
      ["thread:thr_loose", null],
    ]);
  });

  it("treats an assignment to a deleted group as no group", () => {
    const { action } = evaluate(makeTarget(), {
      assignments: { "thread:thr_loose": "gone" },
    });
    expect(action?.detail).toBeUndefined();
    expect(action?.choices?.items.at(-1)).toMatchObject({ selected: true });
  });

  it("hides for project, child, and archived threads, and without groups", () => {
    expect(evaluate(makeTarget({ projectId: "proj_repo" })).action).toBeNull();
    expect(
      evaluate(makeTarget({ parentThreadId: "thr_parent" })).action,
    ).toBeNull();
    expect(evaluate(makeTarget({ archivedAt: 1 })).action).toBeNull();
    expect(evaluate(makeTarget(), { groups: [] }).action).toBeNull();
  });
});
