// A hub and the bbs of its members.

import { afterAll } from "vitest";
import { MultiplayerHub } from "../../hub/server.ts";
import { encodeInviteCode } from "../../hub/protocol.ts";
import { MemoryHubStore, createInvite, inviteMember } from "../../hub/store.ts";
import { FakeBb, until, type Agent } from "./fake-bb.ts";
import { listenOnTestPort } from "./ports.ts";

export interface Team {
  hub: MultiplayerHub;
  store: MemoryHubStore;
  url: string;
  /** A member with a bb of their own, connected. */
  join(name: string, settings?: Record<string, string>): Promise<FakeBb>;
  /** A bb in no team yet, closed with this team. */
  bare(): Promise<FakeBb>;
  /** A bb that is in other teams already joins this one with an invite code. */
  add(bb: FakeBb, name: string): Promise<string>;
  close(): Promise<void>;
}

async function startTeam(teamTitle = "test"): Promise<Team> {
  const store = new MemoryHubStore();
  const hub = await MultiplayerHub.create({ store, name: teamTitle, heartbeatMs: 0 });
  const url = `ws://127.0.0.1:${await listenOnTestPort((port) => hub.listen({ port }))}`;
  const bbs: FakeBb[] = [];
  return {
    hub,
    store,
    url,
    async join(name, settings = {}) {
      const { token } = await inviteMember(store, name, { teamName: teamTitle });
      const bb = await new FakeBb({ hubUrl: url, token, ...settings }).start();
      bbs.push(bb);
      await until(`${name} online`, async () => (await bb.teams())[0]?.state === "connected");
      return bb;
    },
    async bare() {
      const bb = await new FakeBb({}).start();
      bbs.push(bb);
      return bb;
    },
    async add(bb, name) {
      const { secret } = await createInvite(store, {});
      const code = encodeInviteCode({ hubUrl: url, secret, teamName: null });
      const joined = (await bb.host.harness.behavior.callRpc("joinCode", { code, name })) as { key: string; state: string };
      await until(`${name} online in another team`, async () => (await bb.teams()).find((team) => team.key === joined.key)?.state === "connected");
      return joined.key;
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

export async function team(name?: string): Promise<Team> {
  const made = await startTeam(name);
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
