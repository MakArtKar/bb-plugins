import { describe, expect, it } from "vitest";
import {
  ALL_GROUPS_ID,
  createGroupResolver,
  filterByGroup,
  groupAssignmentsSchema,
  groupTileLabel,
  isNavigationItemInGroup,
  newGroupId,
  toggleNavigationItemAllGroups,
  toggleNavigationItemGroup,
  withoutNavigationGroup,
  threadGroupsSchema,
  withoutGroupAssignments,
  type GroupAssignments,
} from "./groups.js";

const PERSONAL = "proj_personal";
const projects = [
  { id: "proj_ml", isPersonal: false },
  { id: "proj_cv", isPersonal: false },
  { id: "proj_new", isPersonal: false },
  { id: PERSONAL, isPersonal: true },
];
const threads = [
  { id: "thr_ml", projectId: "proj_ml", parentThreadId: null },
  { id: "thr_ml_child", projectId: "proj_ml", parentThreadId: "thr_ml" },
  { id: "thr_cv", projectId: "proj_cv", parentThreadId: null },
  { id: "thr_new", projectId: "proj_new", parentThreadId: null },
  { id: "thr_lenses", projectId: PERSONAL, parentThreadId: null },
  { id: "thr_lenses_child", projectId: PERSONAL, parentThreadId: "thr_lenses" },
  { id: "thr_loose", projectId: PERSONAL, parentThreadId: null },
];
const assignments: GroupAssignments = {
  "project:proj_ml": "ml",
  "project:proj_cv": "docs",
  "thread:thr_lenses": "daily",
  "thread:thr_gone": "deleted-group",
};

function resolverFor(value: GroupAssignments = assignments) {
  return createGroupResolver(
    threads,
    new Set([PERSONAL]),
    value,
    new Set(["ml", "docs", "daily"]),
  );
}

describe("createGroupResolver", () => {
  it("files project threads under their project and loose threads by id", () => {
    const resolver = resolverFor();
    expect(resolver.threadGroup(threads[0]!)).toBe("ml");
    expect(resolver.threadGroup(threads[2]!)).toBe("docs");
    expect(resolver.threadGroup(threads[4]!)).toBe("daily");
    expect(resolver.threadGroup(threads[6]!)).toBeNull();
  });

  it("files child threads with their root", () => {
    const resolver = resolverFor();
    expect(resolver.threadGroup(threads[1]!)).toBe("ml");
    expect(resolver.threadGroup(threads[5]!)).toBe("daily");
  });

  it("ignores a project-thread assignment and unknown groups", () => {
    const resolver = resolverFor({
      ...assignments,
      "thread:thr_ml": "docs",
      "project:proj_new": "deleted-group",
    });
    expect(resolver.threadGroup(threads[0]!)).toBe("ml");
    expect(resolver.projectGroup("proj_new")).toBeNull();
  });

  it("survives a parent cycle", () => {
    const resolver = createGroupResolver(
      [
        { id: "a", projectId: PERSONAL, parentThreadId: "b" },
        { id: "b", projectId: PERSONAL, parentThreadId: "a" },
      ],
      new Set([PERSONAL]),
      { "thread:a": "ml" },
      new Set(["ml"]),
    );
    expect(() =>
      resolver.threadGroup({ id: "a", projectId: PERSONAL, parentThreadId: "b" }),
    ).not.toThrow();
  });
});

describe("filterByGroup", () => {
  it("returns the inputs untouched for all", () => {
    const result = filterByGroup(threads, projects, ALL_GROUPS_ID, resolverFor());
    expect(result.threads).toBe(threads);
    expect(result.projects).toBe(projects);
  });

  it("keeps the group's items, unassigned items, and the personal project", () => {
    const result = filterByGroup(threads, projects, "ml", resolverFor());
    expect(result.projects.map((project) => project.id)).toEqual([
      "proj_ml",
      "proj_new",
      PERSONAL,
    ]);
    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thr_ml",
      "thr_ml_child",
      "thr_new",
      "thr_loose",
    ]);
  });

  it("shows loose threads of the active group", () => {
    const result = filterByGroup(threads, projects, "daily", resolverFor());
    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thr_new",
      "thr_lenses",
      "thr_lenses_child",
      "thr_loose",
    ]);
  });
});

describe("group helpers", () => {
  it("derives tile labels", () => {
    expect(groupTileLabel({ name: "ML research" })).toBe("ML");
    expect(groupTileLabel({ name: "Daily", label: "Day" })).toBe("Day");
    expect(groupTileLabel({ name: "Documentationalist" })).toBe("Documentati…");
  });

  it("makes unique slug ids and avoids the reserved all", () => {
    expect(newGroupId("ML research", new Set())).toBe("ml-research");
    expect(newGroupId("ML research", new Set(["ml-research"]))).toBe(
      "ml-research-2",
    );
    expect(newGroupId("All", new Set())).toBe("all-group");
    expect(newGroupId("Документы", new Set())).toBe("group");
  });

  it("drops a deleted group's assignments", () => {
    expect(withoutGroupAssignments(assignments, "docs")).not.toHaveProperty(
      "project:proj_cv",
    );
  });

  it("validates stored values", () => {
    expect(
      threadGroupsSchema.safeParse([
        { id: "ml", name: "ML", icon: "flask" },
        { id: "ml", name: "Again", icon: "sun" },
      ]).success,
    ).toBe(false);
    expect(
      threadGroupsSchema.safeParse([{ id: "all", name: "All", icon: "layers" }])
        .success,
    ).toBe(false);
    expect(groupAssignmentsSchema.safeParse({ "proj_x": "ml" }).success).toBe(
      false,
    );
  });
});

describe("navigation groups", () => {
  const all = ["ml", "docs", "daily"];

  it("shows unlisted items everywhere and listed ones only in their groups", () => {
    const groups = { "gpu/gpus": ["ml"], "x/only-all": [] };
    expect(isNavigationItemInGroup(groups, "plugins/any", "docs")).toBe(true);
    expect(isNavigationItemInGroup(groups, "gpu/gpus", "ml")).toBe(true);
    expect(isNavigationItemInGroup(groups, "gpu/gpus", "docs")).toBe(false);
    expect(isNavigationItemInGroup(groups, "x/only-all", "ml")).toBe(false);
    expect(isNavigationItemInGroup(groups, "x/only-all", ALL_GROUPS_ID)).toBe(true);
  });

  it("toggles from all groups and collapses a full list back to all", () => {
    const withoutDocs = toggleNavigationItemGroup({}, "gpu/gpus", "docs", all);
    expect(withoutDocs).toEqual({ "gpu/gpus": ["ml", "daily"] });
    expect(toggleNavigationItemGroup(withoutDocs, "gpu/gpus", "docs", all)).toEqual({});
    const onlyMl = toggleNavigationItemGroup(withoutDocs, "gpu/gpus", "daily", all);
    expect(onlyMl).toEqual({ "gpu/gpus": ["ml"] });
    expect(toggleNavigationItemGroup(onlyMl, "gpu/gpus", "ml", all)).toEqual({
      "gpu/gpus": [],
    });
  });

  it("toggles All groups between every group and only All", () => {
    const onlyAll = toggleNavigationItemAllGroups({}, "gpu/gpus");
    expect(onlyAll).toEqual({ "gpu/gpus": [] });
    expect(isNavigationItemInGroup(onlyAll, "gpu/gpus", "ml")).toBe(false);
    expect(isNavigationItemInGroup(onlyAll, "gpu/gpus", ALL_GROUPS_ID)).toBe(true);
    expect(toggleNavigationItemAllGroups(onlyAll, "gpu/gpus")).toEqual({});
    expect(
      toggleNavigationItemAllGroups({ "gpu/gpus": ["ml"] }, "gpu/gpus"),
    ).toEqual({});
  });

  it("forgets a deleted group and shows orphaned items everywhere", () => {
    expect(
      withoutNavigationGroup(
        { a: ["ml"], b: ["ml", "docs"], c: ["daily"], d: [] },
        "ml",
      ),
    ).toEqual({ b: ["docs"], c: ["daily"], d: [] });
  });
});
