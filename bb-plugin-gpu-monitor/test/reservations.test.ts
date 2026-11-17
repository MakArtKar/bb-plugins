import { describe, expect, it } from "vitest";
import { nodeStates } from "../src/board";
import { isLive, prune, release, reserve, type NodeState, type Reservation } from "../src/reservations";
import { NOW, app, boardOf, clusterHost, gpus, minutesAgo } from "./fixtures";

/** Node states by name; a node that is not listed left the board. */
const board = (states: Record<string, NodeState>) => (node: string) => states[node] ?? "gone";

const request = (node: string, threadId: string | null, extra: Partial<{ note: string; hours: number; now: number }> = {}) => ({
  node,
  threadId,
  note: "",
  hours: 12,
  source: "cli" as const,
  now: NOW,
  ...extra,
});

function held(node: string, threadId: string | null, expiresInMinutes: number): Reservation {
  return { node, threadId, note: "dflash", since: minutesAgo(30), expiresAt: minutesAgo(-expiresInMinutes), source: "cli" };
}

describe("reserve", () => {
  it("reserves a node for 12 hours", () => {
    const result = reserve([], request("i8015", "thr_a", { note: "dflash" }), board({ i8015: "quiet" }));
    expect(result).toMatchObject({ ok: true, renewed: false });
    if (!result.ok) return;
    expect(result.list).toEqual([
      {
        node: "i8015",
        threadId: "thr_a",
        note: "dflash",
        since: new Date(NOW).toISOString(),
        expiresAt: new Date(NOW + 12 * 3600_000).toISOString(),
        source: "cli",
      },
    ]);
  });

  it("refuses a node that another thread holds and names the holder", () => {
    const current = held("i8015", "thr_a", 60);
    const result = reserve([current], request("i8015", "thr_b"), board({ i8015: "quiet" }));
    expect(result).toEqual({ ok: false, holder: current });
    // A reservation made outside a thread is another holder too.
    expect(reserve([held("i8015", null, 60)], request("i8015", "thr_b"), board({})).ok).toBe(false);
    expect(reserve([current], request("i8015", null), board({})).ok).toBe(false);
  });

  it("renews for the same thread: new end, same start, note kept unless a new one is given", () => {
    const current = held("i8015", "thr_a", 60);
    const result = reserve([current, held("i8022", "thr_b", 60)], request("i8015", "thr_a", { hours: 2 }), board({}));
    expect(result).toMatchObject({ ok: true, renewed: true });
    if (!result.ok) return;
    expect(result.reservation).toMatchObject({ since: current.since, note: "dflash", expiresAt: new Date(NOW + 2 * 3600_000).toISOString() });
    expect(result.list.map((entry) => entry.node).sort()).toEqual(["i8015", "i8022"]);
    const renamed = reserve([current], request("i8015", "thr_a", { note: "eval" }), board({}));
    expect(renamed.ok && renamed.reservation.note).toBe("eval");
  });

  it("lets another thread take a node whose reservation ran out with nothing of the account running", () => {
    const expired = held("i8015", "thr_a", -1);
    const result = reserve([expired], request("i8015", "thr_b"), board({ i8015: "quiet" }));
    expect(result).toMatchObject({ ok: true, renewed: false, reservation: { threadId: "thr_b", since: new Date(NOW).toISOString() } });
    // The node left the board (the holder job ended).
    expect(reserve([expired], request("i8015", "thr_b"), board({ i8015: "gone" })).ok).toBe(true);
  });

  it("keeps a reservation past its time while the node runs the account's processes or nobody can tell", () => {
    const expired = held("i8015", "thr_a", -1);
    expect(reserve([expired], request("i8015", "thr_b"), board({ i8015: "running" })).ok).toBe(false);
    expect(reserve([expired], request("i8015", "thr_b"), board({ i8015: "unknown" })).ok).toBe(false);
  });
});

describe("expiry", () => {
  it("drops on a poll only reservations that ran out and whose node was read without the account's processes", () => {
    const list = [held("i8015", "thr_a", 5), held("i8022", "thr_b", -5), held("i8037", "thr_c", -5), held("i8039", "thr_d", -5), held("i8040", "thr_e", -5)];
    const { kept, dropped } = prune(list, board({ i8015: "quiet", i8022: "quiet", i8037: "running", i8039: "unknown" }), NOW);
    expect(kept.map((entry) => entry.node)).toEqual(["i8015", "i8037", "i8039"]);
    expect(dropped.map((entry) => entry.node)).toEqual(["i8022", "i8040"]);
  });

  it("expires exactly at expiresAt", () => {
    const entry = held("i8015", "thr_a", 0);
    expect(isLive(entry, "quiet", NOW - 1)).toBe(true);
    expect(isLive(entry, "quiet", NOW)).toBe(false);
  });

  it("gives up on a node that nobody could read for a week after the end", () => {
    const entry = held("i8015", "thr_a", 0);
    const day = 86_400_000;
    expect(isLive(entry, "unknown", NOW + 6 * day)).toBe(true);
    expect(isLive(entry, "unknown", NOW + 7 * day)).toBe(false);
    expect(isLive(entry, "running", NOW + 30 * day)).toBe(true);
  });
});

describe("what the polls say about a reserved node", () => {
  const options = { now: NOW, staleMs: 22 * 60_000 };
  const stateOf = (hosts: Parameters<typeof boardOf>[0], node = "i8037") => nodeStates(hosts, boardOf(hosts), options)(node);
  const training = { node: "i8037", apps: [app()] };

  it("is running or quiet only from a fresh reading that listed the GPU processes", () => {
    expect(stateOf([clusterHost("dresden-alpha-egor", [training])])).toBe("running");
    expect(stateOf([clusterHost("dresden-alpha-egor", [{ node: "i8037" }])])).toBe("quiet");
    // Other users' processes do not keep the account's reservation alive.
    expect(stateOf([clusterHost("dresden-alpha-egor", [{ node: "i8037", apps: [app({ mine: false })] }])])).toBe("quiet");
  });

  it("is unknown, so the reservation stays, whenever the node could not be read", () => {
    // The host is paused or its data is old.
    expect(stateOf([clusterHost("dresden-alpha-egor", [training], { stale: true, retryAt: minutesAgo(-5) })])).toBe("unknown");
    expect(stateOf([clusterHost("dresden-alpha-egor", [{ node: "i8037" }], { checkedAt: minutesAgo(40) })])).toBe("unknown");
    // The hop to this one node failed, or the process list was not read.
    expect(stateOf([clusterHost("dresden-alpha-egor", [{ node: "i8037", gpus: [], apps: null, readError: "connection timed out" }])])).toBe("unknown");
    expect(stateOf([clusterHost("dresden-alpha-egor", [{ node: "i8037", apps: null }])])).toBe("unknown");
    // The login failed: the poll lists no job, the node is not on the board.
    const failed = clusterHost("dresden-alpha-egor", [], { reachable: false, error: "ssh: connect to host: Network is unreachable", retryAt: minutesAgo(-4) });
    expect(stateOf([failed])).toBe("unknown");
    // squeue failed: reachable, but no job list.
    const noQueue = clusterHost("dresden-alpha-egor", [], { error: "squeue: error: Unable to contact slurm controller (connect failure)" });
    expect(stateOf([noQueue])).toBe("unknown");
    // Another account's host is down: its jobs might hold the node.
    expect(stateOf([clusterHost("dresden-alpha-egor", [{ node: "i8015" }]), { ...failed, alias: "dresden-alpha-ivan" }])).toBe("unknown");
  });

  it("is gone when every host answered and no running job holds the node", () => {
    expect(stateOf([clusterHost("dresden-alpha-egor", [{ node: "i8015" }]), clusterHost("dresden-alpha-ivan", [])])).toBe("gone");
    expect(stateOf([])).toBe("gone");
  });

  it("is judged once for a node that two accounts hold, and the board agrees with it", () => {
    // c12 split between two accounts: one half is idle, the other trains.
    const hosts = [
      clusterHost("dresden-capella-egor", [{ node: "c12", expected: 2, gpus: gpus("c12", 2) }]),
      clusterHost("dresden-capella-ivan", [{ node: "c12", expected: 2, gpus: gpus("c12", 2, 95, 30000), apps: [app({ user: "ivkl506h" })] }]),
    ];
    expect(stateOf(hosts, "c12")).toBe("running");
    const expired = held("c12", "thr_a", -5);
    const rows = boardOf(hosts, { reservations: [expired] });
    expect(rows.map((row) => [row.alias, row.busy, row.reservation?.threadId ?? null, row.free])).toEqual([
      ["dresden-capella-egor", "idle", "thr_a", false],
      ["dresden-capella-ivan", "ours", "thr_a", false],
    ]);
    expect(prune([expired], nodeStates(hosts, rows, options), NOW).kept).toHaveLength(1);
  });
});

describe("release", () => {
  const list = [held("i8015", "thr_a", 60), held("i8022", null, 60)];

  it("releases the caller's own reservation", () => {
    const result = release(list, "i8015", { threadId: "thr_a", force: false });
    expect(result).toMatchObject({ ok: true, released: { node: "i8015" } });
    expect(result.ok && result.list.map((entry) => entry.node)).toEqual(["i8022"]);
  });

  it("refuses another thread's reservation unless forced", () => {
    expect(release(list, "i8015", { threadId: "thr_b", force: false })).toEqual({ ok: false, holder: list[0] });
    expect(release(list, "i8022", { threadId: "thr_b", force: false })).toEqual({ ok: false, holder: list[1] });
    expect(release(list, "i8015", { threadId: "thr_b", force: true }).ok).toBe(true);
  });

  it("lets a caller outside any thread release any reservation", () => {
    expect(release(list, "i8015", { threadId: null, force: false }).ok).toBe(true);
  });

  it("reports a node that is not reserved", () => {
    expect(release(list, "i8099", { threadId: "thr_a", force: false })).toEqual({ ok: false, holder: null });
  });
});
