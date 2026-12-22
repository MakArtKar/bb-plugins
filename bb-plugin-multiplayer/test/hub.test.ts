import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { HubClient, HubRequestError, normalizeHubUrl, type HubClientOptions } from "../hub/client.ts";
import { HUB_PROTOCOL_VERSION, type EventFrame, type MemberInfo } from "../hub/protocol.ts";
import { MultiplayerHub } from "../hub/server.ts";
import { FileHubStore, MemoryHubStore, inviteMember, removeMember, slugifyMemberId } from "../hub/store.ts";
import { listenOnTestPort } from "./helpers/ports.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function startHub(options: { authTimeoutMs?: number; requestTimeoutMs?: number } = {}) {
  const store = new MemoryHubStore();
  const hub = await MultiplayerHub.create({ store, name: "test", heartbeatMs: 0, ...options });
  const port = await listenOnTestPort((p) => hub.listen({ port: p }));
  cleanups.push(() => hub.close());
  return { hub, store, url: `ws://127.0.0.1:${port}` };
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
  const memberUpdates: MemberInfo[][] = [];
  const c = new HubClient({
    url,
    token,
    minBackoffMs: 50,
    maxBackoffMs: 200,
    onRequest: async ({ from, method, params }) => ({ from, method, params, answeredBy: token.slice(0, 6) }),
    onEvent: (frame) => events.push(frame),
    onMembers: (members) => memberUpdates.push(members),
    ...extra,
  });
  c.start();
  cleanups.push(() => c.stop());
  return { c, events, memberUpdates };
}

describe("hub url", () => {
  it("normalizes http, ws and bare host forms to the ws path", () => {
    expect(normalizeHubUrl("http://h:1")).toBe("ws://h:1/v1/ws");
    expect(normalizeHubUrl("https://team.example.com")).toBe("wss://team.example.com/v1/ws");
    expect(normalizeHubUrl("127.0.0.1:47900")).toBe("ws://127.0.0.1:47900/v1/ws");
    expect(normalizeHubUrl("wss://x/custom")).toBe("wss://x/custom");
    expect(() => normalizeHubUrl("ftp://x")).toThrow();
  });
});

describe("team hub", () => {
  it("welcomes invited members and shows who is online", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    const bob = await hub.invite("Bob");
    expect(alice.member.id).toBe("alice");
    const a = client(url, alice.token);
    await until(() => a.c.state === "connected");
    expect(a.c.me?.id).toBe("alice");
    expect(a.c.hubName).toBe("test");
    expect(a.c.members.find((m) => m.id === "bob")?.online).toBe(false);
    const b = client(url, bob.token);
    await until(() => b.c.state === "connected");
    await until(() => a.c.members.find((m) => m.id === "bob")?.online === true);
    await b.c.stop();
    await until(() => a.c.members.find((m) => m.id === "bob")?.online === false);
  });

  it("rejects an unknown token and reports unauthorized", async () => {
    const { url } = await startHub();
    const x = client(url, "tm_not-a-real-token");
    await until(() => x.c.state === "unauthorized");
    expect(x.c.detail).toMatch(/rejected this member token/u);
  });

  it("refuses the WebSocket upgrade without a valid bearer token (no frame is ever read)", async () => {
    const { hub, url } = await startHub();
    await hub.invite("Alice");
    for (const headers of [{}, { authorization: "Bearer tm_wrong" }, { authorization: "Basic abc" }]) {
      const socket = new WebSocket(`${url}/v1/ws`, { headers });
      const status = await new Promise<number>((resolve) => {
        socket.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
        socket.on("open", () => resolve(101));
      });
      // Terminating a refused handshake emits "error" (ws); without a listener it is uncaught.
      socket.on("error", () => undefined);
      socket.terminate();
      expect(status).toBe(401);
    }
  });

  it("rejects an authenticated socket that never says hello", async () => {
    const { hub, url } = await startHub({ authTimeoutMs: 100 });
    const { token } = await hub.invite("Alice");
    const socket = new WebSocket(`${url}/v1/ws`, { headers: { authorization: `Bearer ${token}` } });
    const code = await new Promise<number>((resolve) => socket.on("close", (c) => resolve(c)));
    expect(code).toBe(4005);
  });

  it("rejects a protocol mismatch", async () => {
    const { hub, url } = await startHub();
    const { token } = await hub.invite("Alice");
    const socket = new WebSocket(`${url}/v1/ws`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((resolve) => socket.on("open", resolve));
    socket.send(JSON.stringify({ t: "hello", token, protocol: HUB_PROTOCOL_VERSION + 1 }));
    const code = await new Promise<number>((resolve) => socket.on("close", (c) => resolve(c)));
    expect(code).toBe(4004);
  });

  it("routes a request to another member and returns the answer", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    const bob = await hub.invite("Bob");
    const a = client(url, alice.token);
    const b = client(url, bob.token, {
      onRequest: async ({ from, method, params }) => ({ echo: params, from, method }),
    });
    await until(() => a.c.state === "connected" && b.c.state === "connected");
    const answer = await a.c.request("bob", "threads.list", { x: 1 });
    expect(answer).toEqual({ echo: { x: 1 }, from: "alice", method: "threads.list" });
  });

  it("passes handler errors back with their code", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    const bob = await hub.invite("Bob");
    const a = client(url, alice.token);
    client(url, bob.token, {
      onRequest: async () => {
        throw new HubRequestError("not_found", "no such thread");
      },
    });
    await until(() => a.c.members.find((m) => m.id === "bob")?.online);
    await expect(a.c.request("bob", "thread.turns", {})).rejects.toMatchObject({
      code: "not_found",
      message: "no such thread",
    });
  });

  it("fails fast for offline, unknown and self targets", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    await hub.invite("Bob");
    const a = client(url, alice.token);
    await until(() => a.c.state === "connected");
    await expect(a.c.request("bob", "x")).rejects.toMatchObject({ code: "offline" });
    await expect(a.c.request("carol", "x")).rejects.toMatchObject({ code: "unknown_member" });
    await expect(a.c.request("alice", "x")).rejects.toMatchObject({ code: "bad_request" });
  });

  it("times out a request the target never answers", async () => {
    const { hub, url } = await startHub({ requestTimeoutMs: 150 });
    const alice = await hub.invite("Alice");
    const bob = await hub.invite("Bob");
    const a = client(url, alice.token);
    client(url, bob.token, { onRequest: () => new Promise(() => {}) });
    await until(() => a.c.members.find((m) => m.id === "bob")?.online);
    await expect(a.c.request("bob", "slow")).rejects.toMatchObject({ code: "timeout" });
  });

  it("fails a pending request when the target disconnects", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    const bob = await hub.invite("Bob");
    const a = client(url, alice.token);
    let started = false;
    const b = client(url, bob.token, {
      onRequest: () => {
        started = true;
        return new Promise(() => {});
      },
    });
    await until(() => a.c.members.find((m) => m.id === "bob")?.online);
    const pending = a.c.request("bob", "slow");
    await until(() => started);
    await b.c.stop();
    await expect(pending).rejects.toMatchObject({ code: "disconnected" });
  });

  it("broadcasts events to other members only", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    const bob = await hub.invite("Bob");
    const carol = await hub.invite("Carol");
    const a = client(url, alice.token);
    const b = client(url, bob.token);
    const c = client(url, carol.token);
    await until(() => a.c.state === "connected" && b.c.state === "connected" && c.c.state === "connected");
    expect(a.c.publish({ type: "thread.changed", threadId: "thr_1" })).toBe(true);
    await until(() => b.events.length === 1 && c.events.length === 1);
    expect(b.events[0]).toMatchObject({ from: "alice", event: { type: "thread.changed", threadId: "thr_1" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(a.events).toHaveLength(0);
  });

  it("disconnects a removed member and a newer connection replaces an older one", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    const bob = await hub.invite("Bob");
    const a = client(url, alice.token);
    const b1 = client(url, bob.token, { minBackoffMs: 10_000 });
    await until(() => a.c.members.find((m) => m.id === "bob")?.online);
    const b2 = client(url, bob.token);
    await until(() => b2.c.state === "connected");
    await until(() => b1.c.state !== "connected");
    await hub.remove("bob");
    await until(() => b2.c.state === "removed");
    await until(() => a.c.members.every((m) => m.id !== "bob"));
  });

  it("reconnects after the hub restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multiplayer-hub-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new FileHubStore(join(dir, "hub.json"));
    const { token } = await inviteMember(store, "Alice");
    const first = await MultiplayerHub.create({ store, heartbeatMs: 0 });
    const port = await listenOnTestPort((p) => first.listen({ port: p }));
    const a = client(`http://127.0.0.1:${port}`, token);
    await until(() => a.c.state === "connected");
    await first.close();
    await until(() => a.c.state === "reconnecting");
    const second = await MultiplayerHub.create({ store, heartbeatMs: 0 });
    cleanups.push(() => second.close());
    await second.listen({ port });
    await until(() => a.c.state === "connected", 5_000);
  });

  it("picks up members invited by the CLI after start (file store)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multiplayer-hub-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new FileHubStore(join(dir, "hub.json"));
    const hub = await MultiplayerHub.create({ store, heartbeatMs: 0, reloadIntervalMs: 50 });
    cleanups.push(() => hub.close());
    const port = await listenOnTestPort((p) => hub.listen({ port: p }));
    // Another process (the CLI) edits the same file.
    const cliStore = new FileHubStore(join(dir, "hub.json"));
    const { token } = await inviteMember(cliStore, "Dave");
    const d = client(`ws://127.0.0.1:${port}`, token);
    await until(() => d.c.state === "connected");
    await removeMember(cliStore, "dave");
    await until(() => d.c.state === "removed");
  });

  it("refuses a second member with the same name unless reissued, keeping the id", async () => {
    const store = new MemoryHubStore();
    const first = await inviteMember(store, "Bob");
    await expect(inviteMember(store, "bob")).rejects.toMatchObject({ code: "member_exists", memberId: "bob" });
    const again = await inviteMember(store, "Bob", { reissue: true });
    expect(again).toMatchObject({ reissued: true, member: { id: "bob" } });
    expect(again.token).not.toBe(first.token);
    expect((await store.load())?.teams[0]?.members).toHaveLength(1);
  });

  it("disconnects a member whose token was reissued", async () => {
    const { hub, url } = await startHub();
    const bob = await hub.invite("Bob");
    const b = client(url, bob.token);
    await until(() => b.c.state === "connected");
    const fresh = await hub.invite("Bob", { reissue: true });
    await until(() => b.c.state === "unauthorized");
    const b2 = client(url, fresh.token);
    await until(() => b2.c.state === "connected");
    expect(b2.c.me?.id).toBe("bob");
  });

  it("a member replaced by another connection backs off instead of flapping", async () => {
    const { hub, url } = await startHub();
    const bob = await hub.invite("Bob");
    const b1 = client(url, bob.token);
    await until(() => b1.c.state === "connected");
    const b2 = client(url, bob.token);
    await until(() => b2.c.state === "connected");
    await until(() => b1.c.state === "replaced");
    expect(b1.c.detail).toMatch(/Another bb/u);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(b2.c.state).toBe("connected");
  });

  it("tells online members when the standalone CLI removes someone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multiplayer-hub-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new FileHubStore(join(dir, "hub.json"));
    const alice = await inviteMember(store, "Alice");
    await inviteMember(store, "Carol");
    const hub = await MultiplayerHub.create({ store, heartbeatMs: 0, reloadIntervalMs: 50 });
    cleanups.push(() => hub.close());
    const port = await listenOnTestPort((p) => hub.listen({ port: p }));
    const a = client(`ws://127.0.0.1:${port}`, alice.token);
    await until(() => a.c.members.some((m) => m.id === "carol"));
    await removeMember(new FileHubStore(join(dir, "hub.json")), "carol");
    await until(() => a.c.members.every((m) => m.id !== "carol"));
  });

  it("the client drops a connection that went silent and reconnects", async () => {
    const { hub, url } = await startHub();
    const alice = await hub.invite("Alice");
    const a = client(url, alice.token, { idleTimeoutMs: 600 });
    await until(() => a.c.state === "connected");
    // Freeze the hub side: no pongs, no frames (a half-open connection).
    const sockets = (hub as unknown as { connections: Map<string, { socket: { pause(): void; _socket: { pause(): void } } }> }).connections;
    for (const connection of sockets.values()) connection.socket._socket.pause();
    await until(() => a.c.state === "reconnecting" || a.c.state === "connecting", 5_000);
    await until(() => a.c.state === "connected", 5_000);
  });

  it("does not lose members when two processes invite at the same time", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multiplayer-hub-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    // Two store objects on one file stand for two CLI processes.
    const a = new FileHubStore(join(dir, "hub.json"));
    const b = new FileHubStore(join(dir, "hub.json"));
    const names = Array.from({ length: 12 }, (_, i) => `Member ${i}`);
    await Promise.all(names.map((name, i) => inviteMember(i % 2 === 0 ? a : b, name)));
    expect((await a.load())?.teams[0]?.members.map((m) => m.name).sort()).toEqual([...names].sort());
  });

  it("stores only token hashes", async () => {
    const store = new MemoryHubStore();
    const { token } = await inviteMember(store, "Eve");
    const state = await store.load();
    expect(JSON.stringify(state)).not.toContain(token);
  });
});

describe("member ids", () => {
  it("spells Cyrillic names in Latin letters", () => {
    expect(slugifyMemberId("Иван")).toBe("ivan");
    expect(slugifyMemberId("Щукин Пётр")).toBe("shchukin-petr");
    expect(slugifyMemberId("José Álvarez")).toBe("jose-alvarez");
  });

  it("gives two people two ids whatever alphabet their names use", async () => {
    const store = new MemoryHubStore();
    const names = ["Иван", "Пётр", "李雷", "韩梅梅", "Ivan"];
    const ids: string[] = [];
    for (const name of names) ids.push((await inviteMember(store, name)).member.id);
    expect(new Set(ids).size).toBe(names.length);
    expect(ids.slice(0, 2)).toEqual(["ivan", "petr"]);
    expect(ids[4]).toBe("ivan-2");
  });
});

describe("who is online", () => {
  it("drops a member whose socket stays open but whose bb stopped answering", async () => {
    const store = new MemoryHubStore();
    const hub = await MultiplayerHub.create({ store, name: "test", heartbeatMs: 100 });
    const port = await listenOnTestPort((p) => hub.listen({ port: p }));
    cleanups.push(() => hub.close());
    const url = `ws://127.0.0.1:${port}`;
    const [bob, carol, frozen] = [await inviteMember(store, "Bob"), await inviteMember(store, "Carol"), await inviteMember(store, "Frozen")];
    const watcher = client(url, bob.token);
    // An older plugin answers the hub's question with "unknown method": that is an answer too.
    client(url, carol.token, {
      onRequest: async () => {
        throw new HubRequestError("unknown_method", "Unknown method");
      },
    });
    // A socket whose WebSocket pings are answered, as a proxy answers them, while the bb behind it says nothing.
    const socket = new WebSocket(`${url}/v1/ws`, { headers: { authorization: `Bearer ${frozen.token}` } });
    cleanups.push(() => socket.terminate());
    socket.on("open", () => socket.send(JSON.stringify({ t: "hello", token: frozen.token, protocol: HUB_PROTOCOL_VERSION })));
    const online = (name: string) => watcher.c.members.find((member) => member.name === name)?.online === true;
    await until(() => online("Frozen") && online("Carol"));
    await until(() => !online("Frozen"), 3_000);
    // Long enough for several questions: the members whose bb answers stay online.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(online("Carol")).toBe(true);
    expect(watcher.c.state).toBe("connected");
  });
});
