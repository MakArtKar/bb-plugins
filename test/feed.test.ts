import { describe, expect, it } from "vitest";
import { ThreadFeed, type EventsReader } from "../src/share/feed.ts";
import type { ThreadEventRow } from "../src/shared/records.ts";

const turn = (turnId: string) => ({ kind: "turn", turnId });

class FakeThread implements EventsReader {
  rows: ThreadEventRow[] = [];
  calls = 0;
  private next = 1;

  add(type: string, turnId: string | null, data: Record<string, unknown> = {}): number {
    const seq = this.next;
    this.next += 1;
    this.rows.push({ seq, type, scope: turnId === null ? { kind: "thread" } : turn(turnId), data });
    return seq;
  }

  async list(args: Parameters<EventsReader["list"]>[0]): Promise<readonly ThreadEventRow[]> {
    this.calls += 1;
    let rows = this.rows.filter((row) => (args.types === undefined || args.types.includes(row.type)) && row.seq > (args.afterSeq ?? 0));
    if (args.order === "desc") rows = [...rows].reverse();
    return structuredClone(rows.slice(0, args.limit ?? 100));
  }

  finishedTurn(id: string, text: string): void {
    this.add("client/turn/requested", null, { requestId: `r-${id}`, input: [{ type: "text", text: `ask ${id}` }], execution: { model: "x" } });
    this.add("turn/started", id, { providerThreadId: "p" });
    this.add("turn/input/accepted", id, { clientRequestId: `r-${id}` });
    this.add("item/started", id, { item: { type: "agentMessage", id: `m-${id}`, text: "" } });
    this.add("item/agentMessage/delta", id, { itemId: `m-${id}`, delta: text });
    this.add("item/completed", id, { item: { type: "agentMessage", id: `m-${id}`, text } });
    this.add("turn/completed", id, { status: "completed", providerCheckpointId: "c" });
  }
}

const types = (records: ReadonlyArray<{ type: string }>) => records.map((record) => record.type);

describe("ThreadFeed", () => {
  it("gives finished turns without the pieces their text came in", async () => {
    const thread = new FakeThread();
    thread.finishedTurn("a", "hello there");
    const { records, hasMore, lastSeq } = await new ThreadFeed(thread, "t").read(0, 1000);
    expect(types(records)).toEqual(["client/turn/requested", "turn/started", "turn/input/accepted", "item/started", "item/completed", "turn/completed"]);
    expect(records[0]!.data).toEqual({ requestId: "r-a", input: [{ type: "text", text: "ask a" }] });
    expect(records[5]!.data).toEqual({ status: "completed" });
    expect(hasMore).toBe(false);
    expect(lastSeq).toBe(7);
  });

  it("streams a running turn and masks a key cut between two pieces", async () => {
    const thread = new FakeThread();
    thread.finishedTurn("a", "old");
    thread.add("client/turn/requested", null, { requestId: "r-b", input: [{ type: "text", text: "go" }] });
    thread.add("turn/started", "b");
    thread.add("item/started", "b", { item: { type: "agentMessage", id: "m", text: "" } });
    const feed = new ThreadFeed(thread, "t");
    const secret = `sk-ant-${"Ab3dEf6hIj".repeat(4)}`;
    let seen = (await feed.read(0, 1000)).lastSeq;
    let live = "";
    for (const piece of ["take this: ", secret.slice(0, 20), `${secret.slice(20)} and`, " then go on\nnext one two three"]) {
      thread.add("item/agentMessage/delta", "b", { itemId: "m", delta: piece });
      const page = await feed.read(seen, 1000);
      seen = page.lastSeq;
      live += page.records.map((record) => record.data.delta).join("");
    }
    expect(live).toBe("take this: [hidden] and then go on\nnext one ");
    thread.add("item/completed", "b", { item: { type: "agentMessage", id: "m", text: `take this: ${secret} and then go on` } });
    const [done] = (await feed.read(seen, 1000)).records;
    expect(done!.data).toEqual({ item: { type: "agentMessage", id: "m", text: "take this: [hidden] and then go on" } });
    // Someone who joins now gets the finished item, not its pieces.
    expect(types((await feed.read(8, 1000)).records)).toEqual(["turn/started", "item/started", "item/completed"]);
  });

  it("pages through a long history in order, with nothing lost or repeated", async () => {
    const thread = new FakeThread();
    for (let i = 0; i < 60; i += 1) thread.finishedTurn(`t${i}`, `answer ${i}`);
    const feed = new ThreadFeed(thread, "t");
    const seqs: number[] = [];
    let after = 0;
    for (;;) {
      const page = await feed.read(after, 37);
      expect(page.records.length).toBeLessThanOrEqual(37);
      seqs.push(...page.records.map((record) => record.seq));
      after = page.lastSeq;
      if (!page.hasMore) break;
    }
    expect(seqs).toHaveLength(60 * 6);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it("keeps several followers in step while turns come and go", async () => {
    const thread = new FakeThread();
    const feed = new ThreadFeed(thread, "t");
    thread.finishedTurn("a", "one");
    const first = await feed.read(0, 1000);
    thread.finishedTurn("b", "two");
    thread.finishedTurn("c", "three");
    const ahead = await feed.read(first.lastSeq, 1000);
    const late = await feed.read(0, 1000);
    const starts = (page: typeof late) => page.records.filter((record) => record.type === "turn/started").map((record) => record.turnId);
    expect(starts(ahead)).toEqual(["b", "c"]);
    expect(starts(late)).toEqual(["a", "b", "c"]);
  });

  it("reads again from the start after bb rewrote the history", async () => {
    const thread = new FakeThread();
    thread.finishedTurn("a", "one");
    const feed = new ThreadFeed(thread, "t");
    await feed.read(0, 1000);
    thread.finishedTurn("b", "wrong");
    await feed.read(0, 1000);
    thread.rows = thread.rows.filter((row) => row.scope?.turnId !== "b" && (row.data as { requestId?: string }).requestId !== "r-b");
    thread.finishedTurn("c", "right");
    feed.reset();
    const text = JSON.stringify((await feed.read(0, 1000)).records);
    expect(text).toContain("right");
    expect(text).not.toContain("wrong");
  });
});
