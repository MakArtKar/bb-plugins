// The whole way through: a hub, the plugin in each member's bb, the mirror
// agent. Only bb itself is a stand-in (helpers/fake-bb.ts).

import { describe, expect, it } from "vitest";
import { until } from "./helpers/fake-bb.ts";
import { encodeInviteCode } from "../hub/protocol.ts";
import { createInvite } from "../hub/store.ts";
import { pair, shared, slow, team } from "./helpers/team.ts";

describe.concurrent("a teammate's thread", () => {
  it("is copied and follows the author live", async () => {
    const { alice, bob } = await pair();
    const { agent, finish } = slow();
    alice.agent = agent;
    const source = await alice.newThread("hello");
    const copy = await until("the copy", () => bob.copy("hello"));
    await until("the question", () => bob.turns(copy)[0]?.asked === "hello");
    expect(bob.turns(copy)[0]!.status).toBeNull();
    finish("hi there");
    await until("the answer", () => bob.turns(copy)[0]?.status === "completed");
    expect(bob.talk(copy)).toEqual(alice.talk(source));
  });

  it("shows the answer while it is being written", async () => {
    const { alice, bob } = await pair();
    let finish = (): void => undefined;
    alice.agent = async ({ say }) => {
      say("one two ");
      say("three ");
      await new Promise<void>((resolve) => (finish = resolve));
      return "one two three four";
    };
    await alice.newThread("count");
    const copy = await until("the copy", () => bob.copy("count"));
    await until("the first words", () => bob.thread(copy).events.some((event) => event.type === "item/agentMessage/delta"));
    expect(bob.turns(copy)[0]!.status).toBeNull();
    finish();
    await until("the end", () => bob.turns(copy)[0]?.status === "completed");
    expect(bob.turns(copy)[0]!.answered).toBe("one two three four");
  });

  it("masks secrets before they leave the author's bb", async () => {
    const { alice, bob } = await pair();
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    alice.agent = ({ say }) => {
      say(`the token is ${secret.slice(0, 12)}`);
      say(`${secret.slice(12)} ok`);
      return `the token is ${secret} ok`;
    };
    const source = await alice.newThread(`use ${secret} please`, { title: "secret" });
    const copy = await until("the copy", () => bob.copy("secret"));
    await until("the answer", () => bob.turns(copy)[0]?.status === "completed");
    expect(alice.turns(source)[0]!.answered).toContain(secret);
    expect(bob.turns(copy)[0]!.answered).toMatch(/^the token is .*hidden.* ok$/u);
    const stored = bob.host.bb.storage.database().prepare("SELECT data FROM records").all();
    const seen = JSON.stringify([stored, bob.thread(copy).events]);
    expect(seen).toContain("the token is");
    expect(seen).not.toContain(secret.slice(4, 20));
  });

  it("stays away when it is older than the team, hidden, or made for a helper", async () => {
    const made = await team();
    const alice = await made.join("Alice");
    const old = await alice.newThread("old", { createdAt: Date.now() - 60_000 });
    const secret = await alice.newThread("private");
    await alice.host.harness.behavior.callRpc("setVisibility", { threadId: secret, visibility: "hidden" });
    await alice.newThread("part of a job", { parentThreadId: old });
    await alice.newThread("open");
    const bob = await made.join("Bob");
    await until("the open thread", () => bob.copy("open"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect([...bob.threads.values()].map((thread) => thread.record.title)).toEqual(["open"]);
  });

  it("follows the author's changes of visibility", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    const set = (visibility: string) => alice.host.harness.behavior.callRpc("setVisibility", { threadId: source, visibility });
    await set("read-only");
    await until("read-only", async () => ((await bob.host.harness.behavior.callRpc("thread", { threadId: copy })) as { visibility: string }).visibility === "read-only");
    await expect(bob.type(copy, "may I?")).rejects.toThrow(/read-only/u);
    await set("hidden");
    await until("archived", () => bob.thread(copy).record.archivedAt !== null);
    await alice.type(source, "while hidden");
    await until("answered", () => alice.turns(source)[1]?.status === "completed");
    await set("public");
    await until("back with what was missed", () => bob.turns(copy)[1]?.status === "completed");
    expect(bob.thread(copy).record.archivedAt).toBeNull();
    expect(bob.talk(copy)).toEqual(alice.talk(source));
  });

  it("is archived, brought back and deleted with the author's", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    alice.archive(source);
    await until("archived", () => bob.thread(copy).record.archivedAt !== null);
    alice.unarchive(source);
    await until("back", () => bob.thread(copy).record.archivedAt === null);
    alice.delete(source);
    await until("deleted", () => !bob.threads.has(copy));
  });

  it("can be archived or deleted by a viewer without touching the author's", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    bob.archive(copy);
    await alice.type(source, "again");
    await until("answered", () => alice.turns(source)[1]?.status === "completed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.turns(copy)).toHaveLength(1);
    bob.unarchive(copy);
    await until("caught up", () => bob.turns(copy)[1]?.status === "completed");
    bob.delete(copy);
    await alice.type(source, "third");
    await until("answered", () => alice.turns(source)[2]?.status === "completed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.copy("hello")).toBeNull();
    expect(alice.threads.has(source)).toBe(true);
  });

  it("catches up after the viewer was away", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    await bob.offline();
    for (const message of ["two", "three"]) {
      await alice.type(source, message);
      await until(message, () => alice.turns(source).at(-1)?.asked === message && alice.turns(source).at(-1)?.status === "completed");
    }
    await bob.online();
    await until("caught up", () => bob.turns(copy).length === 3 && bob.turns(copy)[2]?.status === "completed");
    expect(bob.talk(copy)).toEqual(alice.talk(source));
  });

  it("names the author in a copy even when nobody else wrote in it", async () => {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob, "alone");
    const inCopy = (await bob.host.harness.behavior.callRpc("authors", { threadId: copy })) as { labelled: boolean; turns: Record<string, string> };
    expect(inCopy.labelled).toBe(true);
    expect(Object.values(inCopy.turns)).toContain("Alice");
    // Alice's own thread stays unlabelled while only she writes in it.
    const own = (await alice.host.harness.behavior.callRpc("authors", { threadId: source })) as { labelled: boolean };
    expect(own.labelled).toBe(false);
  });

  it("works for a name in another alphabet, and after leaving and coming back", async () => {
    const made = await team();
    const [alice, georgy] = await Promise.all([made.join("Alice"), made.join("Георгий")]);
    const { source, copy } = await shared(alice, georgy);
    georgy.agent = () => "привет";
    await georgy.type(copy, "вопрос");
    await until("the answer", () => alice.turns(source)[1]?.answered === "привет");
    const authors = await alice.host.harness.behavior.callRpc("authors", { threadId: source });
    expect(JSON.stringify(authors)).toContain("Георгий");
    const [mine] = await georgy.teams();
    expect(JSON.stringify(await georgy.teams())).not.toContain(georgy.token);
    await georgy.host.harness.behavior.callRpc("leave", { team: mine!.key });
    await until("gone from the team", async () => (await alice.teams())[0]!.members.every((member) => member.name !== "Георгий"));
    await alice.type(source, "while away");
    await until("answered", () => alice.turns(source)[2]?.status === "completed");
    expect(georgy.turns(copy)).toHaveLength(2);
    // Back with a new invite: the same copies carry on.
    const { secret } = await createInvite(made.store, {});
    const code = encodeInviteCode({ hubUrl: mine!.hubUrl, secret, teamName: null });
    await georgy.host.harness.behavior.callRpc("joinCode", { code, name: "Георгий" });
    await until("caught up", () => georgy.turns(copy)[2]?.status === "completed");
    expect(georgy.talk(copy)).toEqual(alice.talk(source));
  });
});
