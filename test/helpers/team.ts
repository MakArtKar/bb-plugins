// A hub and the bbs of its members.

import { afterAll } from "vitest";
import { MultiplayerHub } from "../../hub/server.ts";
import { MemoryHubStore, inviteMember } from "../../hub/store.ts";
import { FakeBb, until, type Agent } from "./fake-bb.ts";
import { listenOnTestPort } from "./ports.ts";

export interface Team {
  hub: MultiplayerHub;
  url: string;
  /** A member with a bb of their own, connected. */
  join(name: string, settings?: Record<string, string>): Promise<FakeBb>;
  close(): Promise<void>;
}

async function startTeam(): Promise<Team> {
  const store = new MemoryHubStore();
  const hub = await MultiplayerHub.create({ store, name: "test", heartbeatMs: 0 });
  const url = `ws://127.0.0.1:${await listenOnTestPort((port) => hub.listen({ port }))}`;
  const bbs: FakeBb[] = [];
  return {
    hub,
    url,
    async join(name, settings = {}) {
      const { token } = await inviteMember(store, name);
      const bb = await new FakeBb({ hubUrl: url, token, ...settings }).start();
      bbs.push(bb);
      await until(`${name} online`, async () => ((await bb.host.harness.behavior.callRpc("status")) as { state: string }).state === "connected");
      return bb;
    },
    async close() {
      await Promise.all(bbs.map((bb) => bb.close()));
      await hub.close();
    },
  };
}

const teams: Team[] = [];
afterAll(async () => {
  await Promise.all(teams.splice(0).map((team) => team.close()));
});

export async function team(): Promise<Team> {
  const made = await startTeam();
  teams.push(made);
  return made;
}

export async function pair(): Promise<{ team: Team; alice: FakeBb; bob: FakeBb }> {
  const made = await team();
  const [alice, bob] = await Promise.all([made.join("Alice"), made.join("Bob")]);
  return { team: made, alice, bob };
}

/** An agent that answers when the test says so. */
export function slow(): { agent: Agent; finish(answer: string): void; calls: string[] } {
  const waiting: Array<(answer: string) => void> = [];
  const calls: string[] = [];
  return {
    calls,
    agent: ({ text, signal }) =>
      new Promise((resolve, reject) => {
        calls.push(text);
        waiting.push(resolve);
        signal.addEventListener("abort", () => reject(new Error("stopped")));
      }),
    finish: (answer) => waiting.shift()?.(answer),
  };
}

/** Alice's thread with one finished turn, shown to Bob. */
export async function shared(alice: FakeBb, bob: FakeBb, title = "hello"): Promise<{ source: string; copy: string }> {
  const source = await alice.newThread(title);
  const copy = await until("the copy", () => bob.copy(title));
  await until("the first turn", () => bob.turns(copy)[0]?.status === "completed");
  return { source, copy };
}
