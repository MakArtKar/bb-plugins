// Writing in teammates' threads, the whole way through: a hub, the plugin in each member's bb, the mirror
// agent. Only bb itself is a stand-in (helpers/fake-bb.ts).

import { describe, expect, it } from "vitest";
import { until } from "./helpers/fake-bb.ts";
import { pair, shared, slow } from "./helpers/team.ts";

describe.concurrent("writing in a teammate's thread", () => {
  it("is answered by the writer's own agent, everywhere", async () => {
    const { team: made, alice, bob } = await pair();
    const carol = await made.join("Carol");
    const { source, copy } = await shared(alice, bob);
    const calls: Array<{ text: string; context: string }> = [];
    bob.agent = ({ text, context }) => {
      calls.push({ text, context });
      return "from Bob's agent";
    };
    await bob.type(copy, "my question");
    await until("in Alice's thread", () => alice.turns(source)[1]?.status === "completed");
    const carols = await until("in Carol's copy", () => carol.copy("hello"));
    await until("in both copies", () => bob.turns(copy)[1]?.status === "completed" && carol.turns(carols)[1]?.status === "completed");
    const expected = [
      ["hello", "echo: hello", "completed"],
      ["my question", "from Bob's agent", "completed"],
    ];
    expect(alice.talk(source)).toEqual(expected);
    expect(bob.talk(copy)).toEqual(expected);
    expect(carol.talk(carols)).toEqual(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toBe("my question");
    expect(calls[0]!.context).toContain("Alice: hello");
    expect(calls[0]!.context).toContain("Alice's agent: echo: hello");
    // The thread the agent worked in is hidden, and is not offered to the team.
    const helper = [...bob.threads.values()].find((thread) => thread.metadata.helper === true)!;
    expect(helper.record).toMatchObject({ visibility: "hidden", projectId: "proj_personal" });
    const authors = await alice.host.harness.behavior.callRpc("authors", { threadId: source });
    expect(JSON.stringify(authors)).toContain("Bob");
  });

  it("tells the writer's agent only what is new the second time", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    const contexts: string[] = [];
    bob.agent = ({ context }) => {
      contexts.push(context);
      return "ok";
    };
    await bob.type(copy, "first");
    await until("first", () => bob.turns(copy)[1]?.status === "completed");
    await alice.type(source, "between");
    await until("between", () => bob.turns(copy)[2]?.status === "completed");
    await bob.type(copy, "second");
    await until("second", () => bob.turns(copy)[3]?.status === "completed");
    expect(contexts[1]).toContain("Alice: between");
    expect(contexts[1]).not.toContain("Alice: hello");
    expect(contexts[1]).not.toContain("first");
    expect([...bob.threads.values()].filter((thread) => thread.metadata.helper === true)).toHaveLength(1);
  });

  it("goes one turn at a time, in the author's order", async () => {
    const { team: made, alice, bob } = await pair();
    const carol = await made.join("Carol");
    const { source, copy } = await shared(alice, bob);
    const carols = await until("Carol's copy", () => carol.copy("hello"));
    await until("Carol caught up", () => carol.turns(carols)[0]?.status === "completed");
    const running = slow();
    bob.agent = running.agent;
    await bob.type(copy, "bob 1");
    await until("Bob's turn", () => running.calls.length === 1);
    await carol.type(carols, "carol 1");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await alice.type(source, "alice 1");
    expect(alice.turns(source)).toHaveLength(2);
    running.finish("done");
    await until("all four", () => [alice.turns(source), bob.turns(copy), carol.turns(carols)].every((turns) => turns.length === 4 && turns.every((turn) => turn.status === "completed")), 20_000);
    const order = alice.turns(source).map((turn) => turn.asked);
    expect(order).toEqual(["hello", "bob 1", "carol 1", "alice 1"]);
    expect(bob.turns(copy).map((turn) => turn.asked)).toEqual(order);
    expect(carol.turns(carols).map((turn) => turn.asked)).toEqual(order);
  });

  it("is told to the author's agent with their next message, once", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    bob.agent = () => "the port is 4711";
    await bob.type(copy, "which port?");
    await until("Bob's turn", () => alice.turns(source)[1]?.status === "completed");
    const contexts: string[] = [];
    alice.agent = ({ context }) => {
      contexts.push(context);
      return "ok";
    };
    const fork = alice.fork(source);
    await alice.type(source, "what did Bob find?");
    await until("Alice's turn", () => alice.turns(source)[2]?.status === "completed");
    await alice.type(source, "and now?");
    await until("the next one", () => alice.turns(source)[3]?.status === "completed");
    expect(contexts[0]).toContain("Bob: which port?");
    expect(contexts[0]).toContain("the port is 4711");
    expect(contexts[1]).toBe("");
    // A fork takes the thread's history but not what the agent was told later.
    await alice.type(fork, "in the fork");
    await until("the fork's turn", () => alice.turns(fork)[2]?.status === "completed");
    expect(contexts[2]).toContain("the port is 4711");
    // Teammates see the message without the note.
    await until("Bob's copy", () => bob.turns(copy)[3]?.status === "completed");
    expect(JSON.stringify(bob.thread(copy).events)).not.toContain("teammate-turns");
  });

  it("is stopped by the writer, and not sent again", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    const running = slow();
    bob.agent = running.agent;
    await bob.type(copy, "long job");
    await until("running", () => running.calls.length === 1 && bob.turns(copy).length === 2);
    await bob.stop(copy);
    await until("stopped for Alice", () => alice.turns(source)[1]?.status === "interrupted");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(running.calls).toEqual(["long job"]);
    expect(alice.turns(source)).toHaveLength(2);
    bob.agent = () => "fine";
    await bob.type(copy, "next");
    await until("the next message works", () => bob.turns(copy).at(-1)?.answered === "fine");
    expect(alice.turns(source).map((turn) => turn.status)).toEqual(["completed", "interrupted", "completed"]);
  });

  it("is stopped by the author", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    const running = slow();
    bob.agent = running.agent;
    await bob.type(copy, "long job");
    await until("running", () => running.calls.length === 1);
    await alice.stop(source);
    await until("stopped for Bob", () => bob.turns(copy)[1]?.status === "interrupted");
    const helper = [...bob.threads.values()].find((thread) => thread.metadata.helper === true)!;
    await until("Bob's agent stopped", () => helper.record.status === "idle");
  });

  it("waits while the author is offline, and can be withdrawn", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    await alice.offline();
    await until("Bob sees it", async () => ((await bob.host.harness.behavior.callRpc("thread", { threadId: copy })) as { authorOnline: boolean }).authorOnline === false);
    await bob.type(copy, "are you there?");
    await until("the reason", () => /Alice is offline/u.test(JSON.stringify(bob.thread(copy).queue[0]?.waitingOn)));
    bob.cancel(copy);
    await bob.type(copy, "hello again");
    await alice.online();
    await until("answered", () => bob.turns(copy)[1]?.status === "completed" && alice.turns(source)[1]?.status === "completed");
    expect(alice.turns(source).map((turn) => turn.asked)).toEqual(["hello", "hello again"]);
  });

  it("asks the writer the questions of their agent", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    const payload = { kind: "user_question", questions: [{ id: "q", prompt: "Which colour?", multiSelect: false, allowFreeText: true, options: [{ value: "r", label: "Red" }] }] };
    bob.agent = async ({ ask }) => JSON.stringify(((await ask(payload)) as { answers?: unknown } | null)?.answers ?? null);
    await bob.type(copy, "ask me");
    const [form] = await until("the form", () => bob.host.harness.inspection.pendingInteractions.length > 0 && bob.host.harness.inspection.pendingInteractions);
    expect(form).toMatchObject({ threadId: copy, payload: { questions: [{ prompt: "Which colour?" }] } });
    expect(alice.host.harness.inspection.pendingInteractions).toHaveLength(0);
    bob.host.harness.behavior.submitInteraction(form!.id, { q: { selected: ["r"] } });
    await until("the answer", () => alice.turns(source)[1]?.status === "completed");
    expect(alice.turns(source)[1]!.answered).toBe('{"q":{"selected":["r"]}}');
  });

  it("goes on when the writer closes a question, and ends when it cannot be passed on", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    const question = { kind: "user_question", questions: [{ id: "q", prompt: "Which colour?", multiSelect: false, allowFreeText: true, options: [] }] };
    let payload: Record<string, unknown> = question;
    bob.agent = async ({ ask }) => JSON.stringify(await ask(payload));
    const forms = () => bob.host.harness.inspection.pendingInteractions;
    await bob.type(copy, "ask me");
    await until("the form", () => forms().length > 0);
    bob.host.harness.behavior.cancelInteraction(forms()[0]!.id);
    await until("the answer", () => alice.turns(source)[1]?.status === "completed");
    expect(alice.turns(source)[1]!.answered).toContain("closed the question");
    payload = { kind: "approval", reason: null, availableDecisions: ["allow_once", "deny"], subject: { kind: "command", command: "rm -r build" } };
    await bob.type(copy, "do it");
    await until("the approval", () => forms().length > 0);
    expect(forms()[0]!.payload).toMatchObject({ code: "rm -r build" });
    bob.host.harness.behavior.cancelInteraction(forms()[0]!.id);
    await until("the second answer", () => alice.turns(source)[2]?.status === "completed");
    expect(alice.turns(source)[2]!.answered).toBe('{"decision":"deny"}');
    payload = { kind: "form of another plugin" };
    await bob.type(copy, "something odd");
    await until("the end", () => alice.turns(source)[3]?.status === "failed");
  });
});
