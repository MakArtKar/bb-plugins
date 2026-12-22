import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { HubClient, joinWithInvite, type HubClientOptions } from "../hub/client.ts";
import {
  HUB_METHODS,
  HUB_TARGET,
  encodeInviteCode,
  hubHttpUrl,
  parseInviteCode,
  type EventFrame,
  type TeamDetails,
} from "../hub/protocol.ts";
import { MultiplayerHub } from "../hub/server.ts";
import { FileHubStore, MemoryHubStore, addMember, createInvite, createTeam } from "../hub/store.ts";
import { listenOnTestPort } from "./helpers/ports.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function startHub(store = new MemoryHubStore()) {
  const hub = await MultiplayerHub.create({ store, heartbeatMs: 0 });
  const port = await listenOnTestPort((p) => hub.listen({ port: p }));
  cleanups.push(() => hub.close());
  return { hub, store, url: `ws://127.0.0.1:${port}`, port };
}

function until<T>(predicate: () => T | undefined | null | false, timeoutMs = 3_000): Promise<T> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function client(url: string, token: string, extra: Partial<HubClientOptions> = {}) {
  const events: EventFrame[] = [];
  const c = new HubClient({
    url,
    token,
    minBackoffMs: 50,
    maxBackoffMs: 200,
    onRequest: async ({ from, method }) => ({ from, method }),
    onEvent: (frame) => events.push(frame),
    ...extra,
  });
  c.start();
  cleanups.push(() => c.stop());
  return { c, events };
}

async function connected(url: string, token: string) {
  const member = client(url, token);
  await until(() => member.c.state === "connected");
  return member;
}

const hubCall = <T>(c: HubClient, method: string, params?: unknown) => c.request<T>(HUB_TARGET, method, params);

/** A team with an admin, connected. */
async function teamWithAdmin(store: MemoryHubStore, url: string, teamName = "Core", adminName = "Ann") {
  const team = await createTeam(store, teamName);
  const { token } = await addMember(store, adminName, { team: team.id, role: "admin", owner: true });
  return { team, admin: await connected(url, token) };
}

async function invite(admin: HubClient, url: string, role: "admin" | "member" = "member") {
  const { secret } = await hubCall<{ secret: string }>(admin, HUB_METHODS.inviteCreate, { role });
  return encodeInviteCode({ hubUrl: url, secret, teamName: admin.team?.name ?? null });
}

describe("invite codes", () => {
  it("carry the hub address, the secret and the team name", () => {
    const code = encodeInviteCode({ hubUrl: "wss://h.example/api/x/hub/v1/ws", secret: "inv_abcdefgh", teamName: "Команда" });
    expect(code.startsWith("mp1.")).toBe(true);
    expect(parseInviteCode(` ${code.slice(0, 10)}\n${code.slice(10)} `)).toEqual({
      hubUrl: "wss://h.example/api/x/hub/v1/ws",
      secret: "inv_abcdefgh",
      teamName: "Команда",
    });
    expect(() => parseInviteCode("tm_token")).toThrow(/not a team invite/u);
    expect(() => parseInviteCode("mp1.garbage")).toThrow(/damaged/u);
  });

  it("find the join address next to the WebSocket address, behind a proxy too", () => {
    expect(hubHttpUrl("ws://h:1/v1/ws", "/v1/join")).toBe("http://h:1/v1/join");
    expect(hubHttpUrl("wss://bb.example/api/v1/plugins/multiplayer/http/hub/v1/ws", "/v1/join")).toBe(
      "https://bb.example/api/v1/plugins/multiplayer/http/hub/v1/join",
    );
  });
});

describe("teams on one hub", () => {
  it("keep requests, events and member lists apart, even with the same names", async () => {
    const { store, url } = await startHub();
    const red = await createTeam(store, "Red");
    const blue = await createTeam(store, "Blue");
    const redAnn = await connected(url, (await addMember(store, "Ann", { team: red.id })).token);
    const redBob = await connected(url, (await addMember(store, "Bob", { team: red.id })).token);
    const blueAnn = await connected(url, (await addMember(store, "Ann", { team: blue.id })).token);
    const blueCid = await connected(url, (await addMember(store, "Cid", { team: blue.id })).token);
    expect(redAnn.c.team).toEqual({ id: "red", name: "Red" });
    expect(blueAnn.c.hubName).toBe("Blue");
    expect(redAnn.c.members.map((m) => m.id).sort()).toEqual(["ann", "bob"]);
    expect(blueAnn.c.members.map((m) => m.id).sort()).toEqual(["ann", "cid"]);

    redBob.c.publish({ type: "ping" });
    blueCid.c.publish({ type: "pong" });
    await until(() => redAnn.events.length === 1 && blueAnn.events.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(redAnn.events.map((e) => e.event.type)).toEqual(["ping"]);
    expect(blueAnn.events.map((e) => e.event.type)).toEqual(["pong"]);

    // Bob is in Red: Blue's Ann cannot reach him, and Red's Ann reaches only Red's Bob.
    await expect(blueAnn.c.request("bob", "x")).rejects.toMatchObject({ code: "unknown_member" });
    await expect(redAnn.c.request("bob", "x")).resolves.toEqual({ from: "ann", method: "x" });
  });

  it("read a one-team state file as one team, with the same tokens", async () => {
    const v1 = await addMember(new MemoryHubStore(), "Old");
    const legacy = {
      version: 1,
      name: "Legacy",
      members: [{ id: "old", name: "Old", tokenHash: (await import("../hub/store.ts")).hashToken(v1.token), createdAt: 1, lastSeenAt: null }],
    };
    const { url } = await startHub(new MemoryHubStore(legacy));
    const old = await connected(url, v1.token);
    expect(old.c.team).toEqual({ id: "legacy", name: "Legacy" });
    expect(old.c.role).toBe("member");
  });
});

describe("joining with an invite", () => {
  it("gives a new member a token once; the code is used up after", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const code = await invite(admin.c, url);
    const joined = await joinWithInvite(code, "Bea");
    expect(joined).toMatchObject({ team: { id: "core", name: "Core" }, member: { id: "bea", name: "Bea", role: "member" } });
    expect(joined.hubUrl).toBe(`${url}/v1/ws`);
    const bea = await connected(joined.hubUrl, joined.token);
    await until(() => admin.c.members.find((m) => m.id === "bea")?.online);
    expect(bea.c.role).toBe("member");
    await expect(joinWithInvite(code, "Eve")).rejects.toMatchObject({ code: "invite_invalid" });
  });

  it("refuses a name that is taken and keeps the invite for another try", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const code = await invite(admin.c, url);
    await expect(joinWithInvite(code, "ann")).rejects.toMatchObject({ code: "name_taken" });
    await expect(joinWithInvite(code, "Anna")).resolves.toMatchObject({ member: { id: "anna" } });
  });

  it("refuses expired and revoked invites, and says so when the hub is unreachable", async () => {
    const { store, url, port } = await startHub();
    const { team, admin } = await teamWithAdmin(store, url);
    const expired = await createInvite(store, { team: team.id, ttlMs: -1 });
    await expect(
      joinWithInvite(encodeInviteCode({ hubUrl: url, secret: expired.secret, teamName: null }), "Late"),
    ).rejects.toMatchObject({ code: "invite_invalid" });

    const code = await invite(admin.c, url);
    const details = await hubCall<TeamDetails>(admin.c, HUB_METHODS.teamInfo);
    expect(details.invites).toHaveLength(1);
    expect(JSON.stringify(details)).not.toContain(parseInviteCode(code).secret);
    await hubCall(admin.c, HUB_METHODS.inviteRevoke, { id: details.invites[0]!.id });
    await expect(joinWithInvite(code, "Bea")).rejects.toMatchObject({ code: "invite_invalid" });

    const nowhere = encodeInviteCode({ hubUrl: `ws://127.0.0.1:${port + 1}`, secret: "inv_whatever", teamName: null });
    await expect(joinWithInvite(nowhere, "Bea")).rejects.toMatchObject({ code: "offline" });
  });

  it("an admin invite makes an admin", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const joined = await joinWithInvite(await invite(admin.c, url, "admin"), "Bea");
    expect(joined.member.role).toBe("admin");
  });
});

describe("team administration", () => {
  it("only admins invite, remove and change roles", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const bea = await connected(url, (await joinWithInvite(await invite(admin.c, url), "Bea")).token);
    await expect(hubCall(bea.c, HUB_METHODS.inviteCreate)).rejects.toMatchObject({ code: "forbidden" });
    await expect(hubCall(bea.c, HUB_METHODS.memberRemove, { id: "ann" })).rejects.toMatchObject({ code: "forbidden" });
    const seen = await hubCall<TeamDetails>(bea.c, HUB_METHODS.teamInfo);
    expect(seen.me).toMatchObject({ id: "bea", role: "member", owner: false });
    expect(seen.invites).toEqual([]);

    await hubCall(admin.c, HUB_METHODS.memberRole, { id: "bea", role: "admin" });
    await until(() => bea.c.role === "admin");
    await expect(hubCall(bea.c, HUB_METHODS.inviteCreate)).resolves.toMatchObject({ invite: { role: "member" } });
  });

  it("a removed member is disconnected for good and the others see it", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const bea = await connected(url, (await joinWithInvite(await invite(admin.c, url), "Bea")).token);
    await expect(hubCall(admin.c, HUB_METHODS.memberRemove, { id: "ann" })).rejects.toMatchObject({ code: "bad_request" });
    await hubCall(admin.c, HUB_METHODS.memberRemove, { id: "bea" });
    await until(() => bea.c.state === "removed");
    expect(bea.c.detail).toMatch(/removed from Core/u);
    await until(() => admin.c.members.every((m) => m.id !== "bea"));
  });

  it("the only admin cannot step down or leave; a member can leave", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const bea = await connected(url, (await joinWithInvite(await invite(admin.c, url), "Bea")).token);
    await expect(hubCall(admin.c, HUB_METHODS.memberRole, { id: "ann", role: "member" })).rejects.toMatchObject({
      code: "last_admin",
    });
    await expect(hubCall(admin.c, HUB_METHODS.teamLeave)).rejects.toMatchObject({ code: "last_admin" });
    await expect(hubCall(bea.c, HUB_METHODS.teamLeave)).resolves.toEqual({ deleted: false });
    await until(() => bea.c.state === "removed");
    expect(bea.c.detail).toMatch(/left/u);
    await until(() => admin.c.members.length === 1);
    // Alone now: leaving deletes the team.
    await expect(hubCall(admin.c, HUB_METHODS.teamLeave)).resolves.toEqual({ deleted: true });
    expect((await store.load())?.teams).toEqual([]);
  });

  it("deleting a team disconnects everyone in it and nobody else", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const other = await teamWithAdmin(store, url, "Other", "Oz");
    const bea = await connected(url, (await joinWithInvite(await invite(admin.c, url), "Bea")).token);
    await expect(hubCall(bea.c, HUB_METHODS.teamDelete)).rejects.toMatchObject({ code: "forbidden" });
    await expect(hubCall(admin.c, HUB_METHODS.teamDelete)).resolves.toEqual({ deleted: true });
    await until(() => admin.c.state === "removed" && bea.c.state === "removed");
    expect(bea.c.detail).toMatch(/deleted/u);
    expect(other.admin.c.state).toBe("connected");
  });

  it("an admin renames the team and members hear the new name", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const bea = await connected(url, (await joinWithInvite(await invite(admin.c, url), "Bea")).token);
    await hubCall(admin.c, HUB_METHODS.teamRename, { name: "Core team" });
    await until(() => bea.c.hubName === "Core team");
  });

  it("a hub owner creates another team and becomes its admin", async () => {
    const { store, url } = await startHub();
    const { admin } = await teamWithAdmin(store, url);
    const bea = await connected(url, (await joinWithInvite(await invite(admin.c, url, "admin"), "Bea")).token);
    await expect(hubCall(bea.c, HUB_METHODS.teamCreate, { name: "Side" })).rejects.toMatchObject({ code: "forbidden" });
    const made = await hubCall<{ token: string; team: { id: string } }>(admin.c, HUB_METHODS.teamCreate, { name: "Side" });
    const side = await connected(url, made.token);
    expect(side.c.team).toEqual({ id: "side", name: "Side" });
    expect(side.c.role).toBe("admin");
    expect(side.c.owner).toBe(true);
  });
});

describe("hub command", () => {
  const run = promisify(execFile);
  const cli = (args: string[]) => run(process.execPath, [join(import.meta.dirname, "../hub/cli.ts"), ...args], { timeout: 20_000 });

  it("makes a team whose owner code works against a running hub", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multiplayer-hub-cli-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new FileHubStore(join(dir, "hub.json"));
    const hub = await MultiplayerHub.create({ store, heartbeatMs: 0 });
    cleanups.push(() => hub.close());
    const port = await listenOnTestPort((p) => hub.listen({ port: p }));
    const made = JSON.parse((await cli(["create-team", "Night shift", "--data", dir, "--url", `ws://127.0.0.1:${port}`, "--json"])).stdout) as {
      code: string;
      team: { id: string };
    };
    expect(made.team.id).toBe("night-shift");
    const owner = await joinWithInvite(made.code, "Nora");
    expect(owner.member).toMatchObject({ role: "admin", owner: true });
    // The address was saved: the next code carries it without --url.
    const next = JSON.parse((await cli(["invite", "--team", "night-shift", "--data", dir, "--json"])).stdout) as { code: string };
    expect(parseInviteCode(next.code).hubUrl).toBe(`ws://127.0.0.1:${port}`);
    await expect(joinWithInvite(next.code, "Ned")).resolves.toMatchObject({ member: { role: "member" } });
    const members = JSON.parse((await cli(["members", "--team", "Night shift", "--data", dir, "--json"])).stdout) as unknown[];
    expect(members).toHaveLength(2);
  });
});
