import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TurnReplayer, requestText, sanitizePresentation, shapeFromItem } from "../src/mirror/replay.ts";
import type { ThreadEventRow } from "../src/shared/records.ts";
import { comparable, completedItems, roundTrip, toRecords } from "./helpers/roundtrip.ts";
import { syntheticClaudeRows } from "./fixtures/synthetic-claude.ts";

function load(name: string): ThreadEventRow[] {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as ThreadEventRow[];
}

function expectFaithful(rows: ThreadEventRow[], chunk?: number) {
  const result = roundTrip(rows, chunk);
  expect(result.invalid).toEqual([]);
  const source = completedItems(rows as Array<{ type: string; data?: unknown }>).map(comparable);
  // A teammate's mid-turn steer becomes a user row (input.provider) in the
  // mirror; at the source it is a client request, not an item.
  const mirror = completedItems(result.assembled)
    .filter((item) => item.type !== "userMessage")
    .map(comparable);
  expect(mirror).toEqual(source);
  const boundaries = result.deltas.filter((delta) => delta.kind === "turn.boundary");
  return { result, boundaries };
}

describe("TurnReplayer on a real echo-provider turn", () => {
  const rows = load("echo-thread-rows.json");

  it("rebuilds every item the source thread persisted", () => {
    const { boundaries } = expectFaithful(rows);
    // root turn + the delegated child turn
    expect(boundaries).toHaveLength(2);
  });

  it("gives the same rows when events arrive one at a time (live replay)", () => {
    expectFaithful(rows, 1);
  });

  it("maps the foreign extension kind and icon to ones the mirror owns", () => {
    const { result } = expectFaithful(rows);
    const extension = result.deltas.find(
      (delta) => delta.kind === "item.close" && delta.item.type === "extension",
    );
    expect(extension).toMatchObject({
      item: { kind: "multiplayer/foreign", payload: { sourceKind: "echo-provider/receipt" } },
    });
    const glyphs = result.deltas.flatMap((delta) =>
      "presentation" in delta && delta.presentation ? [delta.presentation.icon.glyph] : [],
    );
    expect(glyphs.some((glyph) => glyph.includes("/"))).toBe(false);
  });

  it("links the child turn to its delegation item", () => {
    const { result } = expectFaithful(rows);
    const childOpen = result.deltas.find((delta) => delta.kind === "turn.open" && delta.parentRef !== undefined);
    expect(childOpen).toBeDefined();
    const childItems = result.assembled.filter(
      (event) => event.type === "item/completed" && (event.item as { parentToolCallId?: string }).parentToolCallId,
    );
    expect(childItems.length).toBeGreaterThan(0);
  });
});

describe("TurnReplayer on a synthetic Claude-style thread", () => {
  const rows = syntheticClaudeRows();

  it("rebuilds reasoning, commands, file changes, tools, web and background work", () => {
    const { result, boundaries } = expectFaithful(rows);
    const types = new Set(completedItems(result.assembled).map((item) => item.type));
    for (const type of [
      "reasoning",
      "agentMessage",
      "commandExecution",
      "fileChange",
      "toolCall",
      "webSearch",
      "webFetch",
      "fileRead",
      "delegation",
      "backgroundTask",
      "planSteps",
    ]) {
      expect(types, type).toContain(type);
    }
    // t1, the child turn of t2, t2, t3
    expect(boundaries.map((delta) => delta.kind === "turn.boundary" && delta.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "failed",
    ]);
  });

  it("is chunking-independent", () => {
    expectFaithful(rows, 3);
  });

  it("shows a teammate's steer inside the turn", () => {
    const { result } = expectFaithful(rows);
    const steer = result.deltas.find((delta) => delta.kind === "input.provider");
    expect(steer).toMatchObject({ text: "also check the README" });
  });

  it("carries the failed turn's error", () => {
    const { result } = expectFaithful(rows);
    const failed = result.deltas.find((delta) => delta.kind === "turn.boundary" && delta.status === "failed");
    expect(failed).toMatchObject({ error: { message: "rate limited" } });
  });
});

describe("TurnReplayer edges", () => {
  it("abort closes open items and ends the turn as interrupted", () => {
    const replayer = new TurnReplayer({ rootTurnId: "t1", inputRequestId: null });
    const opened = replayer.push(
      toRecords([
        { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "t1" }, data: {} },
        {
          seq: 2,
          type: "item/started",
          scope: { kind: "turn", turnId: "t1" },
          data: { item: { type: "commandExecution", id: "i1", command: "sleep 100", cwd: "/w", status: "pending", approvalStatus: null } },
        },
      ]),
    );
    expect(opened).toHaveLength(1);
    const ended = replayer.abort("interrupted", "Lost the connection to the teammate's bb.");
    expect(ended.map((delta) => delta.kind)).toEqual(["item.open", "item.close", "item.close", "turn.boundary"]);
    expect(ended.at(-1)).toMatchObject({ status: "interrupted" });
    expect(replayer.done).toBe(true);
    expect(replayer.push([{ seq: 9, type: "turn/completed", turnId: "t1", data: {} }])).toEqual([]);
  });

  it("ignores other turns of the same thread", () => {
    const replayer = new TurnReplayer({ rootTurnId: "t2", inputRequestId: null });
    const out = replayer.push(
      toRecords([
        {
          seq: 1,
          type: "item/completed",
          scope: { kind: "turn", turnId: "t1" },
          data: { item: { type: "agentMessage", id: "a", text: "old turn" } },
        },
        { seq: 2, type: "turn/completed", scope: { kind: "turn", turnId: "t1" }, data: { status: "completed" } },
      ]),
    );
    expect(out).toEqual([]);
    expect(replayer.done).toBe(false);
  });

  it("caps huge outputs", () => {
    const shape = shapeFromItem(
      { type: "commandExecution", id: "x", command: "cat big", cwd: "/", aggregatedOutput: "x".repeat(500_000), status: "completed" },
      "close",
    ) as { aggregatedOutput: string };
    expect(shape.aggregatedOutput.length).toBeLessThan(210_000);
    expect(shape.aggregatedOutput.endsWith("[cut]")).toBe(true);
  });

  it("drops a presentation it cannot keep and keeps plain glyphs", () => {
    expect(sanitizePresentation({ label: { pending: "a" } })).toBeUndefined();
    expect(sanitizePresentation({ label: { pending: "a", completed: "b" }, icon: { glyph: "Terminal" } })).toEqual({
      label: { pending: "a", completed: "b" },
      icon: { glyph: "Terminal" },
    });
    expect(sanitizePresentation({ label: { pending: "a", completed: "b" }, icon: { glyph: "other/x" } })?.icon.glyph).toBe("Puzzle");
  });

  it("names attachments and hides agent-only text in a request", () => {
    expect(
      requestText([
        { type: "text", text: "look", mentions: [] },
        { type: "text", text: "<secret marker/>", visibility: "agent-only" },
        { type: "localImage", path: "/home/a/shot.png" },
        { type: "localFile", path: "/x/y.pdf", name: "report.pdf" },
      ]),
    ).toBe("look\n[image: shot.png]\n[file: report.pdf]");
  });
});
