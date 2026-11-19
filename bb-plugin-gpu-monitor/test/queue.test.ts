import { describe, expect, it } from "vitest";
import { assignNodes, describeWait, handoffMessage, nodeMatches, type WaitEntry } from "../src/queue";
import type { Reservation } from "../src/reservations";
import { H100, NOW, app, boardOf, clusterHost, gpus, minutesAgo } from "./fixtures";

function waiting(id: string, threadId: string, overrides: Partial<WaitEntry> = {}): WaitEntry {
  return {
    id,
    threadId,
    gpus: 8,
    kind: null,
    hosts: null,
    minHours: null,
    note: "",
    createdAt: minutesAgo(60 - Number(id.slice(1))),
    failures: 0,
    retryAt: null,
    offered: null,
    ...overrides,
  };
}

const alpha = (nodes: Parameters<typeof clusterHost>[1]) => clusterHost("dresden-alpha-egor", nodes);
const capella = clusterHost("dresden-capella-ivan", [
  { node: "c12", jobName: "dima-holder-c1", jobId: "4473720", partition: "capella", expected: 4, gpus: gpus("c12", 4, 0, 4, H100), timeLeft: "2-00:00:00" },
]);

describe("queue matching", () => {
  it("gives the only free node to the entry that waited longest", () => {
    const board = boardOf([alpha([{ node: "i8015" }, { node: "i8037", apps: [app()] }])]);
    const assigned = assignNodes([waiting("w2", "thr_b"), waiting("w1", "thr_a")], board, NOW);
    expect(assigned.map(({ entry, node }) => [entry.id, node.node])).toEqual([["w1", "i8015"]]);
  });

  it("gives each node to one entry", () => {
    const board = boardOf([alpha([{ node: "i8015" }, { node: "i8037" }])]);
    const assigned = assignNodes([waiting("w1", "thr_a"), waiting("w2", "thr_b"), waiting("w3", "thr_c")], board, NOW);
    expect(assigned.map(({ entry, node }) => [entry.id, node.node])).toEqual([
      ["w1", "i8015"],
      ["w2", "i8037"],
    ]);
  });

  it("skips an entry that no free node satisfies and serves the next one", () => {
    const board = boardOf([capella]);
    const assigned = assignNodes([waiting("w1", "thr_a", { gpus: 8 }), waiting("w2", "thr_b", { gpus: 2 })], board, NOW);
    expect(assigned.map(({ entry, node }) => [entry.id, node.node])).toEqual([["w2", "c12"]]);
  });

  it("checks GPU count, kind, hosts and holder time left", () => {
    const [i8015, c12] = boardOf([alpha([{ node: "i8015", timeLeft: "10:00:00" }]), capella]);
    expect(nodeMatches(waiting("w1", "t"), i8015!, NOW)).toBe(true);
    expect(nodeMatches(waiting("w1", "t"), c12!, NOW)).toBe(false);
    expect(nodeMatches(waiting("w1", "t", { gpus: 4, kind: "h100" }), c12!, NOW)).toBe(true);
    expect(nodeMatches(waiting("w1", "t", { gpus: 4, kind: "h100" }), i8015!, NOW)).toBe(false);
    expect(nodeMatches(waiting("w1", "t", { kind: "A100" }), i8015!, NOW)).toBe(true);
    expect(nodeMatches(waiting("w1", "t", { hosts: ["dresden-alpha"] }), i8015!, NOW)).toBe(false);
    expect(nodeMatches(waiting("w1", "t", { hosts: ["dresden-alpha", "dresden-alpha-egor"] }), i8015!, NOW)).toBe(true);
    expect(nodeMatches(waiting("w1", "t", { minHours: 9 }), i8015!, NOW)).toBe(true);
    expect(nodeMatches(waiting("w1", "t", { minHours: 12 }), i8015!, NOW)).toBe(false);
  });

  it("prefers the smallest node that fits, then the holder that lasts longest", () => {
    const board = boardOf([
      alpha([{ node: "i8015", timeLeft: "1-00:00:00" }, { node: "i8037", timeLeft: "5-00:00:00" }]),
      capella,
    ]);
    expect(assignNodes([waiting("w1", "thr_a", { gpus: 2 })], board, NOW)[0]!.node.node).toBe("c12");
    expect(assignNodes([waiting("w1", "thr_a", { gpus: 8 })], board, NOW)[0]!.node.node).toBe("i8037");
  });

  it("leaves out an entry whose hand-off is on its way or failed a moment ago", () => {
    const board = boardOf([alpha([{ node: "i8015" }])]);
    const assigned = (overrides: Partial<WaitEntry>) =>
      assignNodes([waiting("w1", "thr_a", overrides), waiting("w2", "thr_b")], board, NOW).map(({ entry }) => entry.id);
    expect(assigned({ offered: "i8037" })).toEqual(["w2"]);
    expect(assigned({ failures: 1, retryAt: minutesAgo(-3) })).toEqual(["w2"]);
    expect(assigned({ failures: 1, retryAt: minutesAgo(1) })).toEqual(["w1"]);
  });

  it("never hands out a node that is reserved, busy, degraded, stale or not confirmed idle", () => {
    const reservation: Reservation = { node: "i8015", threadId: "thr_x", note: "", since: minutesAgo(5), expiresAt: minutesAgo(-60), source: "cli" };
    const entry = [waiting("w1", "thr_a")];
    expect(assignNodes(entry, boardOf([alpha([{ node: "i8015" }])], { reservations: [reservation] }), NOW)).toEqual([]);
    expect(assignNodes(entry, boardOf([alpha([{ node: "i8015", apps: [app()] }])]), NOW)).toEqual([]);
    expect(assignNodes(entry, boardOf([alpha([{ node: "i8015", apps: [app({ mine: false })] }])]), NOW)).toEqual([]);
    expect(assignNodes(entry, boardOf([alpha([{ node: "i8015", gpuError: "Unknown Error" }])]), NOW)).toEqual([]);
    expect(assignNodes(entry, boardOf([alpha([{ node: "i8015", apps: null }])]), NOW)).toEqual([]);
    expect(assignNodes(entry, boardOf([clusterHost("dresden-alpha-egor", [{ node: "i8015" }], { stale: true })]), NOW)).toEqual([]);
    expect(assignNodes(entry, boardOf([alpha([{ node: "i8015" }])], { idleConfirmMs: 4 * 60_000 }), NOW)).toEqual([]);
    expect(assignNodes(entry, boardOf([alpha([{ node: "i8015" }])]), NOW)).toHaveLength(1);
  });
});

describe("queue messages", () => {
  it("writes the one hand-off message", () => {
    const [node] = boardOf([alpha([{ node: "i8022" }])]);
    expect(handoffMessage(node!, waiting("w1", "thr_a", { note: "Start the DFlash-Gumbel training." }))).toBe(
      "[gpu-monitor] i8022 (8x A100-SXM4-40GB, holder a7r101 #2390711 on dresden-alpha-egor, 5d 2h left) is free and reserved for you for 30 min. Start the DFlash-Gumbel training.",
    );
    expect(handoffMessage(node!, waiting("w1", "thr_a"))).toMatch(/reserved for you for 30 min\.$/);
  });

  it("describes what an entry waits for", () => {
    expect(describeWait(waiting("w1", "t"))).toBe("8+ GPUs");
    expect(describeWait(waiting("w1", "t", { gpus: 1, kind: "h100", hosts: ["dresden-capella"], minHours: 24 }))).toBe(
      "1+ GPU, h100, on dresden-capella, holder 24+ h",
    );
  });
});
