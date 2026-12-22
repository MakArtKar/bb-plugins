// One bb in several teams.

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HubClient } from "../hub/client.ts";
import { addMember, setMemberRole } from "../hub/store.ts";
import { MIGRATIONS, adoptLegacyPeers } from "../src/plugin/db.ts";
import { METHODS } from "../src/shared/wire.ts";
import { until, type FakeBb } from "./helpers/fake-bb.ts";
import { team } from "./helpers/team.ts";

const rpc = (bb: FakeBb, method: string, input: unknown = null) => bb.host.harness.behavior.callRpc(method, input);

/** Alice is in Red (with Bob) and Blue (with Cid); Red came first, so it is her default. */
async function twoTeams() {
  const red = await team("Red");
  const blue = await team("Blue");
  const [alice, bob, cid] = await Promise.all([red.join("Alice"), red.join("Bob"), blue.join("Cid")]);
  const blueKey = await blue.add(alice, "Alice");
  const redKey = (await alice.teams()).find((entry) => entry.key !== blueKey)!.key;
  await until("Cid sees Alice", async () => (await cid.teams())[0]!.members.some((member) => member.name === "Alice" && member.online));
  return { red, blue, alice, bob, cid, redKey, blueKey };
}

describe("one bb in two teams", () => {
  it("shares a thread with one team only, and moves it to the other", async () => {
    const { alice, bob, cid, blueKey } = await twoTeams();
    const source = await alice.newThread("for red");
    const bobCopy = await until("Bob's copy", () => bob.copy("for red"));
    expect(bob.projectName(bobCopy)).toBe("Alice (Red)");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cid.copy("for red")).toBeNull();

    await rpc(alice, "setVisibility", { threadId: source, visibility: "public", team: blueKey });
    const cidCopy = await until("Cid's copy", () => cid.copy("for red"));
    expect(cid.projectName(cidCopy)).toBe("Alice (Blue)");
    await until("gone from Red", () => bob.copy("for red") === null || bob.thread(bobCopy).record.archivedAt !== null);
    const info = (await rpc(alice, "thread", { threadId: source })) as { team: { name: string } };
    expect(info.team.name).toBe("Blue");
  });

  it("answers a team only about its own threads", async () => {
    const { red, alice, bob } = await twoTeams();
    const blueThread = await alice.newThread("blue secret");
    await rpc(alice, "setVisibility", { threadId: blueThread, visibility: "public", team: (await alice.teams()).find((entry) => entry.teamName === "Blue")!.key });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.copy("blue secret")).toBeNull();
    // A Red member who knows the id asks Alice for it directly.
    const { token } = await addMember(red.store, "Eve");
    const eve = new HubClient({ url: red.url, token, onRequest: async () => ({}) });
    eve.start();
    try {
      await until("Eve connected", () => eve.state === "connected");
      const list = (await eve.request("alice", METHODS.listThreads, {})) as { threads: Array<{ title: string }> };
      expect(list.threads.map((thread) => thread.title)).not.toContain("blue secret");
      await expect(eve.request("alice", METHODS.readRecords, { threadId: blueThread, afterSeq: 0 })).rejects.toMatchObject({ code: "not_found" });
      await expect(eve.request("alice", METHODS.requestTurn, { key: "k1", threadId: blueThread, text: "hi" })).rejects.toMatchObject({ code: "not_found" });
    } finally {
      await eve.stop();
    }
  });

  it("lets each team's people write, and names them in the right team", async () => {
    const { alice, cid, blueKey } = await twoTeams();
    const source = await alice.newThread("blue work");
    await rpc(alice, "setVisibility", { threadId: source, visibility: "public", team: blueKey });
    const copy = await until("Cid's copy", () => cid.copy("blue work"));
    await until("the first turn", () => cid.turns(copy)[0]?.status === "completed");
    cid.agent = () => "from cid";
    await cid.type(copy, "cid asks");
    await until("answered at Alice", () => alice.turns(source)[1]?.answered === "from cid");
    const authors = (await rpc(alice, "authors", { threadId: source })) as { labelled: boolean; turns: Record<string, string> };
    expect(authors.labelled).toBe(true);
    expect(Object.values(authors.turns)).toContain("Cid");
  });

  it("keeps threads in their team when the default team changes or is left", async () => {
    const { alice, bob, cid, redKey, blueKey } = await twoTeams();
    const old = await alice.newThread("red before");
    await until("Bob's copy", () => bob.copy("red before"));
    await rpc(alice, "setDefaultTeam", { team: blueKey });
    const fresh = await alice.newThread("blue after");
    await until("Cid's copy", () => cid.copy("blue after"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cid.copy("red before")).toBeNull();
    expect(bob.copy("blue after")).toBeNull();
    expect(((await rpc(alice, "thread", { threadId: old })) as { team: { name: string } }).team.name).toBe("Red");

    // Alice leaves Red: its threads go nowhere else.
    await rpc(alice, "leave", { team: redKey });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cid.copy("red before")).toBeNull();
    expect(((await rpc(alice, "thread", { threadId: old })) as { visibility: string }).visibility).toBe("hidden");
    expect(((await rpc(alice, "thread", { threadId: fresh })) as { team: { name: string } }).team.name).toBe("Blue");
  });

  it("keeps two teammates apart who have the same name in two teams", async () => {
    const red = await team("Red");
    const blue = await team("Blue");
    const [redAlice, bob, blueAlice] = await Promise.all([red.join("Alice"), red.join("Bob"), blue.join("Alice")]);
    await blue.add(bob, "Bob");
    await redAlice.newThread("from red alice");
    await blueAlice.newThread("from blue alice");
    const one = await until("red copy", () => bob.copy("from red alice"));
    const two = await until("blue copy", () => bob.copy("from blue alice"));
    expect(bob.projectName(one)).toBe("Alice (Red)");
    expect(bob.projectName(two)).toBe("Alice (Blue)");
  });

  it("pauses every team and comes back", async () => {
    const { alice, bob, cid } = await twoTeams();
    await rpc(alice, "pause", { paused: true });
    await until("Bob sees Alice offline", async () => (await bob.teams())[0]!.members.find((member) => member.name === "Alice")?.online === false);
    await until("Cid sees Alice offline", async () => (await cid.teams())[0]!.members.find((member) => member.name === "Alice")?.online === false);
    expect(((await rpc(alice, "status")) as { paused: boolean }).paused).toBe(true);
    await rpc(alice, "pause", { paused: false });
    await until("all back", async () => (await alice.teams()).every((entry) => entry.state === "connected"));
  });
});

describe("the first plugin's data", () => {
  it("is moved to the team it came from", () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    db.prepare("INSERT INTO mirrors (member_id, source_id, mirror_id, json) VALUES ('alice', 's1', 'thr_1', ?)").run(JSON.stringify({ memberId: "alice", sourceId: "s1" }));
    db.prepare("INSERT INTO records (member_id, source_id, seq, type, turn_id, data) VALUES ('alice', 's1', 1, 'turn/started', 't', '{}')").run();
    db.prepare("INSERT INTO member_projects (member_id, project_id, name) VALUES ('alice', 'p1', 'Alice (team)')").run();
    db.prepare("INSERT INTO helpers (member_id, source_id, thread_id, told_seq) VALUES ('alice', 's1', 'thr_h', 3)").run();
    db.prepare("INSERT INTO outgoing (key, mirror_id, state, json) VALUES ('o1', 'thr_1', 'waiting', ?)").run(JSON.stringify({ memberId: "alice", key: "o1" }));
    db.prepare("INSERT INTO desk_turns (thread_id, key, json) VALUES ('thr_own', 'k', ?)").run(JSON.stringify({ memberId: "bob", key: "k" }));
    adoptLegacyPeers(db, "abc123");
    adoptLegacyPeers(db, "abc123"); // twice changes nothing
    expect(db.prepare("SELECT member_id, json FROM mirrors").get()).toEqual({ member_id: "abc123:alice", json: JSON.stringify({ memberId: "abc123:alice", sourceId: "s1" }) });
    for (const table of ["records", "member_projects", "helpers"]) {
      expect(db.prepare(`SELECT member_id FROM ${table}`).get()).toEqual({ member_id: "abc123:alice" });
    }
    expect(JSON.parse((db.prepare("SELECT json FROM outgoing").get() as { json: string }).json).memberId).toBe("abc123:alice");
    expect(JSON.parse((db.prepare("SELECT json FROM desk_turns").get() as { json: string }).json).memberId).toBe("abc123:bob");
  });
});

describe("running a team from bb", () => {
  it("an admin invites, revokes and removes; the last admin cannot just leave", async () => {
    const made = await team("Core");
    const [alice, bob] = await Promise.all([made.join("Alice"), made.join("Bob")]);
    await setMemberRole(made.store, undefined, "alice", "admin");
    await made.hub.reload();
    const [core] = await alice.teams();
    await until("Alice is an admin", async () => (await alice.teams())[0]!.role === "admin");

    await expect(rpc(bob, "invite", { team: (await bob.teams())[0]!.key, role: "member" })).rejects.toThrow(/admins/u);
    const invite = (await rpc(alice, "invite", { team: core!.key, role: "member", note: "for Dan" })) as { id: string; code: string };
    const spare = (await rpc(alice, "invite", { team: core!.key, role: "member" })) as { id: string; code: string };
    const view = (await rpc(alice, "team", { team: core!.key })) as { invites: Array<{ id: string; code: string | null; note: string | null }> };
    expect(view.invites.map((entry) => [entry.id, entry.code, entry.note])).toEqual([
      [invite.id, invite.code, "for Dan"],
      [spare.id, spare.code, null],
    ]);
    await rpc(alice, "revokeInvite", { team: core!.key, id: spare.id });

    const dan = await made.bare();
    await expect(rpc(dan, "joinCode", { code: spare.code, name: "Dan" })).rejects.toThrow(/unknown, used or expired/u);
    const joined = (await rpc(dan, "joinCode", { code: invite.code, name: "Dan" })) as { state: string; teamName: string };
    expect(joined).toMatchObject({ state: "connected", teamName: "Core" });
    expect(((await rpc(alice, "team", { team: core!.key })) as { invites: unknown[] }).invites).toEqual([]);

    await rpc(alice, "removeMember", { team: core!.key, id: "dan" });
    await until("Dan is out", async () => (await dan.teams())[0]?.state === "removed");
    await expect(rpc(alice, "leave", { team: core!.key })).rejects.toThrow(/only admin/u);
    await rpc(alice, "setRole", { team: core!.key, id: "bob", role: "admin" });
    await rpc(alice, "leave", { team: core!.key });
    expect(await alice.teams()).toEqual([]);
    await until("Bob runs it now", async () => (await bob.teams())[0]!.members.map((member) => member.name).join() === "Bob");
  });
});
