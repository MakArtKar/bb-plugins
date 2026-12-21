// Reads one thread as teammates may see it.
//
// Finished turns come from bb's history, without the text pieces their items
// were built from. The running turn is kept in memory with its pieces, so
// several teammates following it cost one read, and so its text can be masked
// as a stream (a secret may be cut in two between pieces).

import { DELTA_TYPES, RECORD_TYPES, isRecord, rowToRecord, rowTurnId, type ThreadEventRow } from "../shared/records.ts";
import { LiveMask } from "../shared/secrets.ts";
import type { ReadRecordsResult, SharedRecord } from "../shared/wire.ts";

export interface EventsReader {
  list(args: {
    threadId: string;
    afterSeq?: number;
    beforeSeq?: number;
    order?: "asc" | "desc";
    limit?: number;
    types?: [string, ...string[]];
  }): Promise<readonly ThreadEventRow[]>;
}

const PAGE = 100;
const MAX_ANSWER_CHARS = 4 * 1024 * 1024;

function isTooLarge(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.status === 413 || error.code === "event_data_too_large" || String(error.message).includes("event_data_too_large");
}

/** Pages of events in order; smaller pages when bb says one is too large. */
export async function* eventPages(
  events: EventsReader,
  args: { threadId: string; afterSeq: number; types: [string, ...string[]] },
): AsyncGenerator<readonly ThreadEventRow[]> {
  let cursor = args.afterSeq;
  let size = PAGE;
  for (;;) {
    let page: readonly ThreadEventRow[];
    try {
      page = await events.list({ threadId: args.threadId, afterSeq: cursor, limit: size, types: args.types });
    } catch (error) {
      if (!isTooLarge(error) || size === 1) throw error;
      size = Math.max(1, Math.floor(size / 4));
      continue;
    }
    if (page.length === 0) return;
    yield page;
    cursor = page[page.length - 1]!.seq;
    if (page.length < size) return;
  }
}

export class ThreadFeed {
  /** Records after this seq are in `live`; earlier ones are read from bb. */
  private liveAfter: number | null = null;
  /** The last event seq already looked at. */
  private seen = 0;
  private live: SharedRecord[] = [];
  private readonly masks = new Map<string, LiveMask>();
  /** Where `live` may start once the next turn begins. */
  private trimAt: number | null = null;
  private catching: Promise<void> | null = null;
  private generation = 0;

  private readonly events: EventsReader;
  private readonly threadId: string;

  constructor(events: EventsReader, threadId: string) {
    this.events = events;
    this.threadId = threadId;
  }

  /** Forget everything read: bb rewrote the thread's history (an edited message). */
  reset(): void {
    this.generation += 1;
    this.liveAfter = null;
    this.seen = 0;
    this.live = [];
    this.masks.clear();
    this.trimAt = null;
    this.catching = null;
  }

  async read(afterSeq: number, limit: number): Promise<ReadRecordsResult> {
    await this.catchUp();
    const records: SharedRecord[] = [];
    let chars = 0;
    let lastSeq = afterSeq;
    const take = (record: SharedRecord): boolean => {
      const size = JSON.stringify(record.data).length;
      if (records.length > 0 && (records.length >= limit || chars + size > MAX_ANSWER_CHARS)) return false;
      records.push(record);
      chars += size;
      return true;
    };
    const liveAfter = this.liveAfter ?? 0;
    if (afterSeq < liveAfter) {
      for await (const page of eventPages(this.events, { threadId: this.threadId, afterSeq, types: RECORD_TYPES })) {
        for (const row of page) {
          if (row.seq > liveAfter) break;
          if (!DELTA_TYPES.has(row.type)) {
            const record = rowToRecord(row);
            if (record !== null && !take(record)) return { records, lastSeq, hasMore: true };
          }
          lastSeq = row.seq;
        }
        if (page[page.length - 1]!.seq > liveAfter) break;
      }
    }
    for (const record of this.live) {
      if (record.seq <= Math.max(afterSeq, liveAfter)) continue;
      if (!take(record)) return { records, lastSeq, hasMore: true };
      lastSeq = record.seq;
    }
    return { records, lastSeq: Math.max(lastSeq, this.seen), hasMore: false };
  }

  /** Read what bb has added since the last call. */
  private catchUp(): Promise<void> {
    this.catching ??= this.catchUpNow(this.generation).finally(() => {
      this.catching = null;
    });
    return this.catching;
  }

  private async catchUpNow(generation: number): Promise<void> {
    if (this.liveAfter === null) {
      const start = await this.findLiveStart();
      if (generation !== this.generation) return;
      this.liveAfter = start;
      this.seen = start;
    }
    for await (const page of eventPages(this.events, { threadId: this.threadId, afterSeq: this.seen, types: RECORD_TYPES })) {
      if (generation !== this.generation) return;
      for (const row of page) {
        this.seen = row.seq;
        this.add(row);
      }
    }
  }

  /** Just before the running turn, or the end of the thread when none runs. */
  private async findLiveStart(): Promise<number> {
    const rows = await this.events.list({
      threadId: this.threadId,
      order: "desc",
      limit: PAGE,
      types: ["turn/started", "turn/completed"],
    });
    const ended = new Set<string>();
    for (const row of rows) {
      const turnId = rowTurnId(row);
      if (turnId === null) continue;
      if (row.type === "turn/completed") ended.add(turnId);
      else if (isRecord(row.data) && row.data.parentToolCallId === undefined) {
        return ended.has(turnId) ? this.lastSeq() : row.seq - 1;
      }
    }
    return this.lastSeq();
  }

  private async lastSeq(): Promise<number> {
    const [last] = await this.events.list({ threadId: this.threadId, order: "desc", limit: 1, types: RECORD_TYPES });
    return last?.seq ?? 0;
  }

  private add(row: ThreadEventRow): void {
    const record = rowToRecord(row);
    if (record === null) return;
    if (DELTA_TYPES.has(row.type)) {
      const itemId = String(record.data.itemId);
      const key = `${itemId}\n${row.type}`;
      let mask = this.masks.get(key);
      if (mask === undefined) {
        mask = new LiveMask({ code: row.type.endsWith("outputDelta") });
        this.masks.set(key, mask);
      }
      const delta = typeof record.data.delta === "string" ? mask.push(record.data.delta) : "";
      if (delta !== "") this.live.push({ ...record, data: { itemId, delta } });
      return;
    }
    const isRoot = record.data.parentToolCallId === undefined;
    if (row.type === "turn/started" && isRoot && this.trimAt !== null) {
      const cut = this.trimAt;
      this.live = this.live.filter((entry) => entry.seq > cut);
      this.liveAfter = cut;
      this.trimAt = null;
    }
    if (row.type === "item/completed" && isRecord(record.data.item)) {
      // The finished item carries its whole text: its pieces are not needed any more.
      const itemId = String(record.data.item.id);
      for (const key of [...this.masks.keys()]) if (key.startsWith(`${itemId}\n`)) this.masks.delete(key);
      this.live = this.live.filter((entry) => !(DELTA_TYPES.has(entry.type) && entry.data.itemId === itemId));
    }
    this.live.push(record);
    if (row.type === "turn/completed" && isRoot) this.trimAt = row.seq;
  }
}
