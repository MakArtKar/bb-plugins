// A hand-built thread in the shape bb persists for Claude Code / Codex turns:
// reasoning, commands with streamed output, file changes, MCP tools, web
// search/fetch, a delegated child turn, a background task, a steer, usage,
// and a failed turn. Content is synthetic.

import type { ThreadEventRow } from "../../src/shared/records.ts";

export function syntheticClaudeRows(): ThreadEventRow[] {
  const rows: ThreadEventRow[] = [];
  let seq = 0;
  const thread = { kind: "thread" } as const;
  const turn = (turnId: string) => ({ kind: "turn", turnId }) as const;
  const add = (type: string, scope: ThreadEventRow["scope"], data: Record<string, unknown>) => {
    seq += 1;
    rows.push({ seq, type, scope, data: { providerThreadId: "p1", ...data } });
  };
  const started = (t: string, item: Record<string, unknown>) => add("item/started", turn(t), { item });
  const completed = (t: string, item: Record<string, unknown>) => add("item/completed", turn(t), { item });
  const pres = (pending: string, done: string, glyph: string) => ({
    label: { pending, completed: done },
    icon: { glyph },
  });

  // ---- turn 1: the user's request, lots of tools, a steer ------------------
  add("client/turn/requested", thread, {
    requestId: "creq_1",
    input: [{ type: "text", text: "fix the flaky test", mentions: [] }],
    target: { kind: "thread-start" },
    initiator: "user",
  });
  add("turn/started", turn("t1"), {});
  add("turn/input/accepted", turn("t1"), { clientRequestId: "creq_1" });
  started("t1", { type: "reasoning", id: "r1", summary: [], content: [] });
  add("item/reasoning/textDelta", turn("t1"), { itemId: "r1", delta: "Let me look " });
  add("item/reasoning/textDelta", turn("t1"), { itemId: "r1", delta: "at the test." });
  completed("t1", { type: "reasoning", id: "r1", summary: [], content: ["Let me look at the test."] });
  const command = {
    type: "commandExecution",
    id: "c1",
    command: "npm test -- flaky",
    cwd: "/work/app",
    status: "pending",
    approvalStatus: null,
    presentation: pres("Running tests", "Ran tests", "Terminal"),
  };
  started("t1", command);
  add("item/commandExecution/outputDelta", turn("t1"), { itemId: "c1", delta: "FAIL flaky.test.ts\n" });
  completed("t1", { ...command, status: "completed", aggregatedOutput: "FAIL flaky.test.ts\n", exitCode: 1, durationMs: 1234 });
  const read = { type: "fileRead", id: "f1", path: "/work/app/flaky.test.ts", status: "pending", presentation: pres("Reading", "Read", "FileText") };
  started("t1", read);
  completed("t1", { ...read, status: "completed" });
  add("client/turn/requested", thread, {
    requestId: "creq_2",
    input: [{ type: "text", text: "also check the README", mentions: [] }],
    target: { kind: "steer", expectedTurnId: "t1" },
    initiator: "user",
  });
  add("turn/input/accepted", turn("t1"), { clientRequestId: "creq_2" });
  const change = {
    type: "fileChange",
    id: "fc1",
    changes: [{ path: "/work/app/flaky.test.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" }],
    status: "pending",
    approvalStatus: null,
    presentation: pres("Editing", "Edited", "FilePen"),
  };
  started("t1", change);
  completed("t1", { ...change, status: "completed" });
  const tool = {
    type: "toolCall",
    id: "tc1",
    server: "github",
    tool: "search_issues",
    arguments: { query: "flaky" },
    status: "pending",
    presentation: pres("Searching issues", "Searched issues", "github-plugin/octocat"),
  };
  started("t1", tool);
  completed("t1", { ...tool, status: "completed", result: { items: [{ number: 12 }] }, durationMs: 88 });
  const search = { type: "webSearch", id: "ws1", queries: ["vitest flaky timers"], resultText: null };
  started("t1", search);
  completed("t1", { ...search, resultText: "Use fake timers." });
  const fetch = { type: "webFetch", id: "wf1", url: "https://vitest.dev/guide", prompt: "timers?", pattern: null, resultText: null };
  started("t1", fetch);
  completed("t1", { ...fetch, resultText: "vi.useFakeTimers()" });
  const plan = {
    type: "planSteps",
    id: "ps1",
    steps: [
      { step: "Reproduce", status: "completed" },
      { step: "Fix", status: "active" },
    ],
    explanation: "Two steps.",
    status: "pending",
  };
  started("t1", plan);
  completed("t1", { ...plan, status: "completed", steps: [{ step: "Reproduce", status: "completed" }, { step: "Fix", status: "completed" }] });
  started("t1", { type: "agentMessage", id: "m1", text: "" });
  add("item/agentMessage/delta", turn("t1"), { itemId: "m1", delta: "Fixed: the test " });
  add("item/agentMessage/delta", turn("t1"), { itemId: "m1", delta: "now uses fake timers." });
  completed("t1", { type: "agentMessage", id: "m1", text: "Fixed: the test now uses fake timers." });
  add("thread/tokenUsage/updated", turn("t1"), {
    tokenUsage: {
      total: { totalTokens: 1500, inputTokens: 1000, cachedInputTokens: 200, outputTokens: 500, reasoningOutputTokens: 50 },
      last: { totalTokens: 1500, inputTokens: 1000, cachedInputTokens: 200, outputTokens: 500, reasoningOutputTokens: 50 },
      modelContextWindow: 200000,
    },
  });
  add("thread/contextWindowUsage/updated", turn("t1"), {
    contextWindowUsage: { usedTokens: 1500, modelContextWindow: 200000, estimated: false },
  });
  add("turn/completed", turn("t1"), { status: "completed" });

  // ---- turn 2: a delegated child turn and a background task -----------------
  add("client/turn/requested", thread, {
    requestId: "creq_3",
    input: [
      { type: "text", text: "now review it", mentions: [] },
      { type: "localImage", path: "/home/alice/shot.png" },
    ],
    target: { kind: "new-turn" },
    initiator: "user",
  });
  add("turn/started", turn("t2"), {});
  add("turn/input/accepted", turn("t2"), { clientRequestId: "creq_3" });
  const delegation = {
    type: "delegation",
    id: "d1",
    childRef: "agent-1",
    label: "Review the fix",
    status: "pending",
    background: false,
    presentation: pres("Reviewing", "Reviewed", "Users"),
  };
  started("t2", delegation);
  add("turn/started", turn("t2c"), { parentToolCallId: "d1" });
  started("t2c", { type: "reasoning", id: "r2", summary: [], content: [], parentToolCallId: "d1" });
  completed("t2c", { type: "reasoning", id: "r2", summary: ["Checking"], content: ["Looks right."], parentToolCallId: "d1" });
  const childCommand = {
    type: "commandExecution",
    id: "c2",
    command: "git diff",
    cwd: "/work/app",
    status: "pending",
    approvalStatus: null,
    parentToolCallId: "d1",
  };
  started("t2c", childCommand);
  completed("t2c", { ...childCommand, status: "completed", aggregatedOutput: "diff --git", exitCode: 0 });
  started("t2c", { type: "agentMessage", id: "m2", text: "", parentToolCallId: "d1" });
  completed("t2c", { type: "agentMessage", id: "m2", text: "LGTM", parentToolCallId: "d1" });
  add("turn/completed", turn("t2c"), { status: "completed" });
  completed("t2", { ...delegation, status: "completed", summary: "LGTM" });
  const task = {
    type: "backgroundTask",
    id: "bg1",
    familyId: "bg1",
    taskType: "local_bash",
    description: "npm run build",
    status: "pending",
    taskStatus: "running",
    skipTranscript: false,
    foreground: false,
  };
  started("t2", task);
  add("item/backgroundTask/progress", thread, { item: { ...task, taskStatus: "running", summary: "building" } });
  add("item/backgroundTask/completed", thread, {
    item: { ...task, status: "completed", taskStatus: "completed", summary: "build ok" },
  });
  completed("t2", { type: "agentMessage", id: "m3", text: "Reviewed and built." });
  add("turn/completed", turn("t2"), { status: "completed" });

  // ---- turn 3: fails ---------------------------------------------------------
  add("client/turn/requested", thread, {
    requestId: "creq_4",
    input: [{ type: "text", text: "ship it", mentions: [] }],
    target: { kind: "new-turn" },
    initiator: "user",
  });
  add("turn/started", turn("t3"), {});
  add("turn/input/accepted", turn("t3"), { clientRequestId: "creq_4" });
  started("t3", { type: "agentMessage", id: "m4", text: "" });
  completed("t3", { type: "agentMessage", id: "m4", text: "Starting…" });
  add("turn/completed", turn("t3"), { status: "failed", error: { message: "rate limited" } });
  return rows;
}
