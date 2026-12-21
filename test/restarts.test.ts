// A teammate's answer is running when something goes away and comes back.

import { describe, expect, it } from "vitest";
import { until, type FakeBb } from "./helpers/fake-bb.ts";
import { pair, shared, slow } from "./helpers/team.ts";

describe.concurrent("when something restarts in the middle", () => {
  async function bobAnswers(): Promise<{ alice: FakeBb; bob: FakeBb; source: string; copy: string; finish(answer: string): void }> {
    const { alice, bob } = await pair();
    const { source, copy } = await shared(alice, bob);
    const running = slow();
    bob.agent = running.agent;
    await bob.type(copy, "long job");
    await until("running", () => running.calls.length === 1);
    await until("shown", () => bob.turns(copy)[1]?.asked === "long job");
    return { alice, bob, source, copy, finish: running.finish };
  }

  /** Everyone can go on, and both see the same turns. */
  async function goesOn({ alice, bob, source, copy }: { alice: FakeBb; bob: FakeBb; source: string; copy: string }): Promise<void> {
    bob.agent = () => "still here";
    await bob.type(copy, "after");
    await until("Bob goes on", () => alice.turns(source).at(-1)?.answered === "still here", 8_000).catch((e: unknown) => { console.log("ALICE\n" + alice.dump() + "\nBOB\n" + bob.dump()); throw e; });
    await alice.type(source, "me too");
    await until("Alice goes on", () => alice.turns(source).at(-1)?.answered === "echo: me too");
    await until("the copy agrees", () => bob.turns(copy).at(-1)?.answered === "echo: me too");
    expect(alice.turns(source).filter((turn) => turn.asked === "after")).toHaveLength(1);
    expect(alice.turns(source).filter((turn) => turn.status === null)).toHaveLength(0);
    expect(bob.turns(copy).filter((turn) => turn.status === null)).toHaveLength(0);
  }

  it("the writer's bb", async () => {
    const all = await bobAnswers();
    await all.bob.restart();
    await until("closed for Alice", () => all.alice.turns(all.source)[1]?.status === "interrupted", 15_000);
    await goesOn(all);
  }, 40_000);

  it("the author's bb", async () => {
    const all = await bobAnswers();
    await all.alice.restart();
    expect(all.alice.turns(all.source)[1]!.status).toBe("interrupted");
    await goesOn(all);
  }, 40_000);

  it("the plugin on both sides, while bb refuses records for a moment", async () => {
    const all = await bobAnswers();
    await Promise.all([all.alice.reload(), all.bob.reload()]);
    all.alice.refuseEvents = 2;
    await until("closed for Alice", () => all.alice.turns(all.source)[1]?.status === "interrupted", 25_000);
    await goesOn(all);
  }, 60_000);

  it("the network of the writer: the answer goes on where it stopped", async () => {
    const all = await bobAnswers();
    await all.bob.offline();
    all.finish("done while away");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(all.alice.turns(all.source)[1]!.status).toBeNull();
    await all.bob.online();
    await until("the answer arrives", () => all.alice.turns(all.source)[1]?.status === "completed");
    expect(all.alice.turns(all.source)[1]!.answered).toBe("done while away");
    await goesOn(all);
  }, 40_000);
});
