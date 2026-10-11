import { describe, expect, it } from "vitest";
import {
  addNode,
  counts,
  createWorkflow,
  editNode,
  linkAnchors,
  migrateV1,
  newWorkflowId,
  parsePlan,
  readyNodes,
  removeNode,
  setStatus,
  setStatuses,
  unlinkAnchors,
  WORKFLOW_ID,
  WorkflowError,
  type Actor,
  type Workflow,
} from "../src/model";
import { formatWorkflow, taskBrief, threadInstructions } from "../src/format";

const T0 = "2026-10-05T10:00:00.000Z";
const AGENT_A: Actor = { kind: "agent", threadId: "thr_a" };
const AGENT_B: Actor = { kind: "agent", threadId: "thr_b" };
const USER: Actor = { kind: "user", threadId: null };
const NO_NAMES = new Map<string, string>();

// The PhD example from the plugin's design discussion.
const PHD_PLAN = JSON.stringify({
  title: "PhD enrollment",
  nodes: [
    { id: "fill-docs", title: "Fill in the document set" },
    { id: "send-docs", title: "Email the documents", after: ["fill-docs"] },
    { id: "wait-link", title: "Wait for the reply with the link", after: ["send-docs"] },
    { id: "apply", title: "Apply through the link", after: ["wait-link"] },
    { id: "book", title: "Book the meeting", after: ["apply"] },
    { id: "calendar", title: "Add the meeting to the calendar", after: ["book"] },
    { id: "telegram", title: "Send the meeting to Telegram", after: ["book"] },
    { id: "meeting", title: "Go to the meeting", owner: "user", after: ["calendar", "telegram"] },
    { id: "collect", title: "Collect and save the documents", after: ["meeting"] },
  ],
});

function phd(anchors = { threads: ["thr_a"], tasks: [] as { id: string; key: string }[] }): Workflow {
  return createWorkflow("wf-abc123", parsePlan(PHD_PLAN), "fallback", anchors, AGENT_A, T0);
}

describe("plans", () => {
  it("creates a workflow with defaults and links", () => {
    const workflow = phd({ threads: ["thr_a", "thr_a"], tasks: [{ id: "t1", key: "DOC-1" }] });
    expect(workflow.title).toBe("PhD enrollment");
    expect(workflow.threads).toEqual(["thr_a"]);
    expect(workflow.tasks).toEqual([{ id: "t1", key: "DOC-1" }]);
    expect(workflow.nodes.find((node) => node.id === "meeting")?.owner).toBe("user");
    expect(readyNodes(workflow).map((node) => node.id)).toEqual(["fill-docs"]);
    expect(workflow.history[0]).toMatchObject({ by: "agent", threadId: "thr_a" });
  });

  it("makes workflow ids in the documented shape", () => {
    expect(newWorkflowId()).toMatch(WORKFLOW_ID);
  });

  it("accepts a bare array and dependency aliases", () => {
    const plan = parsePlan('[{"id":"a","title":"A"},{"id":"b","title":"B","deps":"a"},{"id":"c","title":"C","depends_on":["b"]}]');
    expect(plan.nodes.map((node) => node.after)).toEqual([undefined, ["a"], ["b"]]);
  });

  it("rejects cycles, unknown steps and bad ids", () => {
    const create = (text: string) => createWorkflow("wf-abc123", parsePlan(text), "x", { threads: [], tasks: [] }, AGENT_A, T0);
    expect(() => create('[{"id":"a","title":"A","after":["b"]},{"id":"b","title":"B","after":["a"]}]')).toThrow(/cycle/);
    expect(() => create('[{"id":"a","title":"A","after":["zzz"]}]')).toThrow(/unknown step "zzz"/);
    expect(() => parsePlan('[{"id":"Bad Id","title":"A"}]')).toThrow(WorkflowError);
    expect(() => parsePlan('{"nodes":[{"id":"a","title":"A","color":"red"}]}')).toThrow(/plan/);
    expect(() => parsePlan("not json")).toThrow(/valid JSON/);
  });
});

describe("status changes", () => {
  it("reports the steps a done step unblocks", () => {
    let workflow = phd();
    workflow = setStatus(workflow, "fill-docs", "done", AGENT_A, T0).workflow;
    const change = setStatus(workflow, "send-docs", "done", AGENT_A, T0, { note: "sent to admissions" });
    expect(change.unblocked.map((node) => node.id)).toEqual(["wait-link"]);
    expect(change.workflow.nodes.find((node) => node.id === "send-docs")?.notes[0]).toMatchObject({ text: "sent to admissions", threadId: "thr_a" });
  });

  it("records which thread took a step and frees it on reopen", () => {
    let workflow = setStatus(phd(), "fill-docs", "in_progress", AGENT_B, T0).workflow;
    expect(workflow.nodes[0]!.threadId).toBe("thr_b");
    // The user marks it done from the app: the thread that did the work stays.
    workflow = setStatus(workflow, "fill-docs", "done", USER, T0).workflow;
    expect(workflow.nodes[0]!.threadId).toBe("thr_b");
    workflow = setStatus(workflow, "fill-docs", "todo", USER, T0).workflow;
    expect(workflow.nodes[0]!.threadId).toBeNull();
  });

  it("needs a reason to wait and drops it when the step moves on", () => {
    expect(() => setStatus(phd(), "wait-link", "waiting", AGENT_A, T0)).toThrow(/reason/);
    let workflow = setStatus(phd(), "wait-link", "waiting", AGENT_A, T0, { waitingFor: "reply from admissions" }).workflow;
    expect(workflow.nodes.find((node) => node.id === "wait-link")?.waitingFor).toBe("reply from admissions");
    workflow = setStatus(workflow, "wait-link", "done", AGENT_A, T0).workflow;
    expect(workflow.nodes.find((node) => node.id === "wait-link")?.waitingFor).toBeNull();
  });

  it("warns about open dependencies but allows out-of-order completion", () => {
    expect(setStatus(phd(), "apply", "done", USER, T0).openDeps).toEqual(["wait-link"]);
  });

  it("waits for every parallel branch", () => {
    let workflow = phd();
    for (const id of ["fill-docs", "send-docs", "wait-link", "apply", "book"]) {
      workflow = setStatus(workflow, id, "done", AGENT_A, T0).workflow;
    }
    workflow = setStatus(workflow, "calendar", "done", AGENT_A, T0).workflow;
    expect(readyNodes(workflow).map((node) => node.id)).toEqual(["telegram"]);
    const change = setStatus(workflow, "telegram", "skipped", AGENT_A, T0);
    expect(change.unblocked.map((node) => node.id)).toEqual(["meeting"]);
    expect(counts(change.workflow)).toMatchObject({ total: 9, closed: 7, ready: 1 });
  });
});

describe("editing", () => {
  it("adds a step between existing ones", () => {
    const workflow = addNode(phd(), "scan", { title: "Scan the passport", after: ["fill-docs"], before: ["send-docs"] }, AGENT_A, T0);
    expect(workflow.nodes.find((node) => node.id === "send-docs")?.deps).toEqual(["fill-docs", "scan"]);
  });

  it("refuses an edit that makes a cycle", () => {
    expect(() => editNode(phd(), "fill-docs", { after: ["collect"] }, AGENT_A, T0)).toThrow(/cycle/);
  });

  it("rewires around a removed step", () => {
    const workflow = removeNode(phd(), "book", AGENT_A, T0);
    expect(workflow.nodes.find((node) => node.id === "calendar")?.deps).toEqual(["apply"]);
    expect(workflow.nodes.find((node) => node.id === "telegram")?.deps).toEqual(["apply"]);
  });
});

describe("links", () => {
  it("links and unlinks threads and tasks without duplicates", () => {
    let workflow = linkAnchors(phd(), { threads: ["thr_a", "thr_b"], tasks: [{ id: "t1", key: "DOC-1" }] }, AGENT_A, T0);
    workflow = linkAnchors(workflow, { threads: [], tasks: [{ id: "t1", key: "DOC-1" }] }, AGENT_A, T0);
    expect(workflow.threads).toEqual(["thr_a", "thr_b"]);
    expect(workflow.tasks).toHaveLength(1);
    workflow = unlinkAnchors(workflow, { threads: ["thr_a"], taskIds: ["t1"] }, USER, T0);
    expect(workflow.threads).toEqual(["thr_b"]);
    expect(workflow.tasks).toEqual([]);
  });
});

describe("migration", () => {
  it("converts a version-1 workflow and keeps its wait as the reason", () => {
    const v1 = {
      version: 1,
      threadId: "thr_old",
      title: "Old",
      goal: "",
      nodes: [
        {
          id: "a",
          title: "A",
          description: "",
          deps: [],
          owner: "agent",
          status: "waiting",
          due: null,
          wait: { condition: "a reply", nextCheckAt: null, everyMs: null, until: null, lastCheckAt: null, checks: 0 },
          notes: [{ at: T0, by: "agent", text: "sent" }],
          links: [],
          createdAt: T0,
          updatedAt: T0,
          doneAt: null,
        },
      ],
      history: [{ at: T0, by: "agent", nodeId: null, text: "Created" }],
      createdAt: T0,
      updatedAt: T0,
    };
    const migrated = migrateV1(v1, "wf-zzz999");
    expect(migrated?.threads).toEqual(["thr_old"]);
    expect(migrated?.nodes[0]).toMatchObject({ status: "waiting", waitingFor: "a reply", threadId: null });
    expect(migrateV1({ version: 2 }, "wf-zzz999")).toBeNull();
  });
});

describe("text output", () => {
  it("lists steps in dependency order with markers and owners", () => {
    let workflow = setStatus(phd(), "fill-docs", "done", AGENT_A, T0).workflow;
    workflow = setStatus(workflow, "send-docs", "in_progress", AGENT_B, T0).workflow;
    const text = formatWorkflow(workflow, new Map([["thr_b", "Docs thread"]]), "thr_a");
    expect(text).toMatch(/\[x\] fill-docs/);
    expect(text).toMatch(/\[>\] send-docs .*by "Docs thread" \(thr_b\)/);
    expect(text).toMatch(/Linked to: thread this thread/);
    expect(text.indexOf("fill-docs")).toBeLessThan(text.indexOf("collect"));
  });

  it("tells a thread which workflows it sees and which steps are its own", () => {
    const workflow = setStatus(phd(), "fill-docs", "in_progress", AGENT_A, T0).workflow;
    const text = threadInstructions([{ workflow, via: ["thread", "DOC-1"] }], "thr_a");
    expect(text).toMatch(/wf-abc123 "PhD enrollment" via this thread, task DOC-1/);
    expect(text).toMatch(/Yours in progress: fill-docs/);
    expect(threadInstructions([{ workflow, via: ["thread"] }], "thr_other")).not.toMatch(/Yours/);
    expect(formatWorkflow(workflow, NO_NAMES, null)).toMatch(/by thr_a/);
  });
});

describe("several steps at once", () => {
  it("closes several steps in one change and reports what became ready", () => {
    const change = setStatuses(phd(), ["fill-docs", "send-docs", "fill-docs"], "done", AGENT_A, T0, { note: "both sent" });
    const byId = new Map(change.workflow.nodes.map((node) => [node.id, node]));
    expect(byId.get("fill-docs")?.status).toBe("done");
    expect(byId.get("send-docs")?.status).toBe("done");
    expect(byId.get("send-docs")?.notes.at(-1)?.text).toBe("both sent");
    expect(change.unblocked.map((node) => node.id)).toEqual(["wait-link"]);
    expect(change.openDeps).toEqual([]);
  });

  it("changes nothing when one id is unknown", () => {
    const workflow = phd();
    expect(() => setStatuses(workflow, ["fill-docs", "nope"], "done", AGENT_A, T0)).toThrow(WorkflowError);
    expect(workflow.nodes.find((node) => node.id === "fill-docs")?.status).toBe("todo");
  });

  it("reports open steps before the named ones", () => {
    const change = setStatuses(phd(), ["send-docs"], "done", AGENT_A, T0);
    expect(change.openDeps).toEqual(["fill-docs"]);
  });
});

describe("agent texts", () => {
  it("briefs a task thread with the plan and the rules to keep it in step", () => {
    const text = taskBrief([phd({ threads: [], tasks: [{ id: "t1", key: "DOC-1" }] })], NO_NAMES)!;
    expect(text).toContain("Workflow wf-abc123  PhD enrollment — 0/9 done");
    expect(text).toContain("fill-docs");
    expect(text).toContain("several steps, one, or none");
    expect(text).toContain("change the plan");
    expect(taskBrief([], NO_NAMES)).toBeNull();
  });

  it("gives the reconcile rules in the session instructions too", () => {
    const text = threadInstructions([{ workflow: phd(), via: ["thread"] }], "thr_a");
    expect(text).toContain("wf-abc123");
    expect(text).toContain("compare the request with the plan");
    expect(text).not.toContain("Ready:");
  });
});
