import { describe, expect, it, vi } from "vitest";
import { decideAutoStart, LOCAL_SEEN_KEY, markSeen, seenKey, type SeenRpc, type SeenState } from "../lib/seen";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

/** A server that keys "seen" by the acting person, like server.ts does with plugin KV. */
function fakeServer() {
  const kv = new Map<string, unknown>();
  let person: string | null = null;
  const rpc: SeenRpc = {
    async state(): Promise<SeenState> {
      return { personId: person, seen: person !== null && kv.has(seenKey(person)), autoStart: true };
    },
    async markSeen() {
      if (person) kv.set(seenKey(person), { at: "now" });
      return { personId: person };
    },
  };
  return { rpc, kv, actAs: (id: string | null) => (person = id) };
}

describe("seen state", () => {
  it("is kept per person: one person seeing the tour does not hide it from another", async () => {
    const server = fakeServer();
    const storage = memoryStorage();
    server.actAs("per_owner");
    const first = await decideAutoStart(server.rpc, storage);
    expect(first).toEqual({ start: true, personId: "per_owner" });
    await markSeen(server.rpc, storage, "per_owner");
    expect(await decideAutoStart(server.rpc, storage)).toEqual({ start: false, reason: "seen" });

    // Same browser, another person: the server answer wins over localStorage.
    server.actAs("per_anna");
    expect(await decideAutoStart(server.rpc, storage)).toEqual({ start: true, personId: "per_anna" });
  });

  it("falls back to localStorage when the server knows no person", async () => {
    const server = fakeServer();
    const storage = memoryStorage();
    expect(await decideAutoStart(server.rpc, storage)).toEqual({ start: true, personId: null });
    const spy = vi.spyOn(server.rpc, "markSeen");
    await markSeen(server.rpc, storage, null);
    expect(spy).not.toHaveBeenCalled();
    expect(storage.map.has(LOCAL_SEEN_KEY)).toBe(true);
    expect(await decideAutoStart(server.rpc, storage)).toEqual({ start: false, reason: "seen" });
  });

  it("never starts when the server cannot be asked (waiting for approval, offline)", async () => {
    const rpc: SeenRpc = { state: () => Promise.reject(new Error("403")), markSeen: () => Promise.resolve() };
    expect(await decideAutoStart(rpc, memoryStorage())).toEqual({ start: false, reason: "unavailable" });
  });

  it("respects the autoStart setting", async () => {
    const rpc: SeenRpc = {
      state: async () => ({ personId: "per_x", seen: false, autoStart: false }),
      markSeen: async () => undefined,
    };
    expect(await decideAutoStart(rpc, memoryStorage())).toEqual({ start: false, reason: "disabled" });
  });

  it("markSeen survives a failing server and disabled storage", async () => {
    const rpc: SeenRpc = { state: async () => ({ personId: null, seen: false, autoStart: true }), markSeen: () => Promise.reject(new Error("down")) };
    const broken = { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => {} };
    await expect(markSeen(rpc, broken, "per_x")).resolves.toBeUndefined();
  });
});
