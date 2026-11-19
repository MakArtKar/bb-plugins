// @vitest-environment jsdom
// The GPUs page with its Nodes view, rendered from app.tsx with fake RPC.
import { fireEvent, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { beforeEach, describe, expect, it } from "vitest";
import type { BoardView, Snapshot } from "../server";
import { app as gpuApp, boardOf, clusterHost, gpus, minutesAgo } from "./fixtures";

const now = Date.now();
const checkedAt = minutesAgo(1, now);
const hosts = [
  clusterHost(
    "dresden-alpha-egor",
    [
      { node: "i8015" },
      { node: "i8022", gpus: gpus("i8022", 7), timeLeft: "3:00:00" },
      { node: "i8037", apps: [gpuApp()] },
    ],
    { checkedAt },
  ),
];
const snapshot: Snapshot = {
  hosts,
  refreshing: false,
  refreshingAliases: [],
  lastRefreshAt: checkedAt,
  notice: null,
  autoRefreshMinutes: 0,
  background: { minutes: 10, lastRunAt: checkedAt, nextRunAt: null, waiting: null },
};
const board: BoardView = {
  nodes: boardOf(hosts, {
    now,
    reservations: [
      { node: "i8037", threadId: "thr_a", note: "DFlash-Gumbel stage 2", since: minutesAgo(30, now), expiresAt: minutesAgo(-600, now), source: "cli" },
    ],
  }),
  queue: [
    { id: "w1", threadId: "thr_b", gpus: 8, kind: "a100", hosts: null, minHours: 24, note: "Start the ablation.", createdAt: minutesAgo(12, now), failures: 0, retryAt: null, offered: null },
  ],
  threadTitles: { thr_a: "DFlash Gumbel training", thr_b: "Ablation sweep" },
};

async function open() {
  const app = await loadPluginApp(() => import("../app"));
  return renderSlot(app.navPanels[0]!, { subPath: "" }, {
    rpc: { snapshot: () => snapshot, refresh: () => snapshot, autoRefresh: () => snapshot, board: () => board },
  });
}

describe("GPUs page", () => {
  beforeEach(() => localStorage.clear());

  it("opens on the host cards and switches to the node board", async () => {
    const slot = await open();
    expect(await slot.findByText("dresden-alpha-egor")).toBeTruthy();
    expect(slot.queryByText("Wait queue")).toBeNull();
    expect(slot.inspection.rpcCalls.map((call) => call.method)).not.toContain("board");

    fireEvent.click(slot.getByRole("button", { name: "Nodes" }));
    const table = await slot.findByRole("table", { name: "GPU nodes" });
    expect(localStorage.getItem("bb-gpu-monitor:view")).toBe("nodes");
    expect(slot.queryByText("Hide running")).toBeNull();
    expect(slot.getByText("3 in running jobs · 1 free · 1 reserved")).toBeTruthy();

    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getAllByRole("cell")[0]!.textContent)).toEqual(["i8015alpha", "i8022alpha", "i8037alpha"]);
    const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map((cell) => cell.textContent);

    // node, GPUs seen/expected, health pill, use, holder until
    expect(cells(rows[0]!).slice(1, 4)).toEqual(["8/8A100", "ok", "free"]);
    expect(cells(rows[0]!)[4]).toMatch(/^in 5d 2h · .*a7r101 · dresden-alpha-egor$/);
    expect(cells(rows[1]!).slice(1, 3)).toEqual(["7/8A100", "degraded"]);
    expect(cells(rows[1]!)[3]).toContain("idle");
    expect(within(rows[1]!).getByText("degraded").getAttribute("title")).toBe("7 of 8 GPUs visible");
    expect(cells(rows[1]!)[4]).toMatch(/^in 2h 5\dm/);
    expect(cells(rows[2]!)[3]).toMatch(/^oursreservedDFlash Gumbel traininguntil .*DFlash-Gumbel stage 2egsh587h: python train.py --config dflash.yaml$/);

    fireEvent.click(within(rows[2]!).getByRole("button", { name: "DFlash Gumbel training" }));
    expect(slot.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_a" }]);

    // The wait queue below the table.
    expect(slot.getByText("1 thread, first come first served")).toBeTruthy();
    expect(slot.getByText("w1")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Ablation sweep" })).toBeTruthy();
    expect(slot.getByText("8+ GPUs, a100, holder 24+ h")).toBeTruthy();
    expect(slot.getByText("Start the ablation.")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("remembers the Nodes view and shows an empty board and queue", async () => {
    localStorage.setItem("bb-gpu-monitor:view", "nodes");
    board.nodes = [];
    board.queue = [];
    const slot = await open();
    expect(await slot.findByText("No running job of a monitored account holds a node in the last snapshot.")).toBeTruthy();
    expect(slot.getByText("nobody is waiting for a node")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Hosts" }));
    expect(await slot.findByText("dresden-alpha-egor")).toBeTruthy();
    slot.lifecycle.unmount();
  });
});
