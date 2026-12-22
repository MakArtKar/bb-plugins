// Teams on a hub this bb runs: on this computer, behind bb's address, or on a machine of this bb.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { afterAll, describe, expect, it } from "vitest";
import hostEntry from "../host.ts";
import { parseInviteCode } from "../hub/protocol.ts";
import { FakeBb, until } from "./helpers/fake-bb.ts";

const rpc = (bb: FakeBb, method: string, input: unknown = null) => bb.host.harness.behavior.callRpc(method, input);

type Status = { key: string; state: string; role: string; hubUrl: string; hosted: { kind: string; port: number } | null; members: Array<{ name: string; online: boolean }> };

const bbs: FakeBb[] = [];
async function bb(options: ConstructorParameters<typeof FakeBb>[1] = {}): Promise<FakeBb> {
  const made = await new FakeBb({}, options).start();
  bbs.push(made);
  return made;
}
afterAll(async () => {
  await Promise.all(bbs.splice(0).map((each) => each.close()));
  await hostEntry.dispose?.();
});

async function invite(alice: FakeBb, team: string): Promise<string> {
  return ((await rpc(alice, "invite", { team, role: "member" })) as { code: string }).code;
}

describe("a hub on this computer", () => {
  it("makes a team in one step, and a teammate joins with a code", async () => {
    const alice = await bb();
    const bob = await bb();
    const options = (await rpc(alice, "hostOptions")) as { here: { url: string | null } };
    expect(options.here.url).toMatch(/^ws:\/\/[\d.]+:\d+\/v1\/ws$/u);

    const made = (await rpc(alice, "createTeam", { teamName: "Home", myName: "Alice", where: { kind: "here" } })) as Status;
    expect(made).toMatchObject({ state: "connected", role: "admin", hosted: { kind: "here" } });
    expect(made.hubUrl).toMatch(/^ws:\/\/[\d.]+:\d+\/v1\/ws$/u);
    expect(made.hubUrl).not.toContain("127.0.0.1");

    const joined = (await rpc(bob, "joinCode", { code: await invite(alice, made.key), name: "Bob" })) as Status;
    expect(joined.state).toBe("connected");
    await alice.newThread("at home");
    await until("Bob's copy", () => bob.copy("at home"));

    // Deleting the last team stops the hub.
    const deleted = await alice.host.harness.behavior.runCli(["delete", "Home"]);
    expect(deleted).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("deleted") });
    await until("Bob is told", async () => (await bob.teams())[0]?.state === "removed");
  });

  it("survives a restart: the hub comes back on the same port", async () => {
    const alice = await bb();
    const made = (await rpc(alice, "createTeam", { teamName: "Again", myName: "Alice", where: { kind: "here" } })) as Status;
    await alice.restart();
    await until("connected again", async () => (await alice.teams())[0]?.state === "connected");
    expect(((await alice.teams())[0] as unknown as Status).hubUrl).toBe(made.hubUrl);
  });
});

describe("a hub behind bb's address", () => {
  const appUrl = "https://bb.example.test";
  const publicUrl = "wss://bb.example.test/api/v1/plugins/multiplayer/http/hub/v1/ws";

  it("gives teammates bb's address and passes their connections on to the hub", async () => {
    const alice = await bb({ appUrl });
    const options = (await rpc(alice, "hostOptions")) as { here: { url: string | null } };
    expect(options.here.url).toBe(publicUrl);

    const made = (await rpc(alice, "createTeam", { teamName: "Web", myName: "Alice", where: { kind: "here" } })) as Status;
    expect(made).toMatchObject({ state: "connected", hubUrl: publicUrl });
    const code = parseInviteCode(await invite(alice, made.key));
    expect(code.hubUrl).toBe(publicUrl);

    // Joining goes through bb's route.
    const http = alice.host.harness.behavior;
    const answer = await http.fetchHttp("POST", "/hub/v1/join", { body: JSON.stringify({ secret: code.secret, name: "Bob" }), headers: { "content-type": "application/json" } });
    const joined = (await answer.json()) as { ok: boolean; token: string; member: { name: string } };
    expect(joined).toMatchObject({ ok: true, member: { name: "Bob" } });

    // So does the WebSocket: Bob gets the hub's welcome and is online for Alice.
    const socket = await http.experimental_openWebSocket("/hub/v1/ws", { headers: { authorization: `Bearer ${joined.token}` } });
    await socket.receive(JSON.stringify({ t: "hello", token: joined.token, protocol: 1 }));
    await until("the welcome", () => socket.sent.some((frame) => typeof frame === "string" && frame.includes('"welcome"')));
    await until("Bob online", async () => ((await alice.teams())[0] as unknown as Status).members.some((member) => member.name === "Bob" && member.online));
    await socket.close(1000, "bye");
    await until("Bob offline", async () => ((await alice.teams())[0] as unknown as Status).members.some((member) => member.name === "Bob" && !member.online));

    // A wrong token is turned away the way the hub itself does it.
    const stranger = await http.experimental_openWebSocket("/hub/v1/ws", { headers: { authorization: "Bearer tm_nope" } });
    await until("refused", () => stranger.closeCalls[0]?.code === 4001);
    const health = await http.fetchHttp("GET", "/hub/healthz");
    expect(health.status).toBe(200);
  });
});

describe("a hub on a machine of this bb", () => {
  it("runs the hub through the host entry and stops it with the last team", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "machine-hub-"));
    const leases = { taken: 0, released: 0 };
    const lifecycle = new AbortController();
    const context = {
      signal: lifecycle.signal,
      lifecycle: { signal: lifecycle.signal },
      experimental_paths: { dataDir, tempDir: dataDir },
      experimental_emitSignal: async () => undefined,
      experimental_watch: async () => ({ dispose: async () => undefined }),
      experimental_retainWorker: () => {
        leases.taken += 1;
        return { dispose: async () => void (leases.released += 1) };
      },
    };
    const handlers = hostEntry.handlers as unknown as Record<string, (input: unknown, context: unknown) => unknown>;
    const alice = await bb({
      machines: [makeHostResponse({ id: "host_main", name: "this one" }), makeHostResponse({ id: "host_srv", name: "srv", status: "connected" })],
      callHostRpc: ({ method, input }) => handlers[method]!(input, context),
    });

    const options = (await rpc(alice, "hostOptions")) as { machines: Array<{ hostId: string; name: string; connected: boolean }> };
    expect(options.machines).toEqual([{ hostId: "host_srv", name: "srv", connected: true }]);

    const made = (await rpc(alice, "createTeam", { teamName: "Srv", myName: "Alice", where: { kind: "machine", hostId: "host_srv" } })) as Status;
    expect(made).toMatchObject({ state: "connected", role: "admin", hosted: { kind: "machine" } });
    expect(made.hubUrl).toMatch(/^ws:\/\/[\d.]+:\d+\/v1\/ws$/u);
    expect(leases.taken).toBe(1);

    const bob = await bb();
    expect(((await rpc(bob, "joinCode", { code: await invite(alice, made.key), name: "Bob" })) as Status).state).toBe("connected");

    await rpc(alice, "deleteTeam", { team: made.key });
    await until("the hub stops", () => leases.released === 1);
    const calls = alice.host.harness.inspection.experimental_hostRpcCalls.map((call: { method: string }) => call.method);
    expect(calls).toContain("hubRelease");
  });
});
