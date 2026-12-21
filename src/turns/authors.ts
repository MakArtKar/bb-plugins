// Who wrote each message of a thread, for the name labels.

import { isRecord, rowTurnId } from "../shared/records.ts";
import { eventPages, type EventsReader } from "../share/feed.ts";
import { turnWriter } from "../shared/wire.ts";
import { markedWriter } from "./transcript.ts";

export interface Writers {
  /** Turn id -> member id. */
  turns: Map<string, string>;
  /** The seq of a message's request -> member id. */
  messages: Map<number, string>;
}

/** The writers, except for what the thread's own author (or, in a copy, this bb's user) wrote. */
export async function threadWriters(events: EventsReader, threadId: string, isCopy: boolean): Promise<Writers> {
  const turns = new Map<string, string>();
  const messages = new Map<number, string>();
  const requests = new Map<string, { seq: number; by: string | null }>();
  for await (const page of eventPages(events, { threadId, afterSeq: 0, types: ["client/turn/requested", "turn/input/accepted"] })) {
    for (const row of page) {
      const data = isRecord(row.data) ? row.data : {};
      if (row.type === "client/turn/requested") {
        const by = isCopy ? markedWriter(data.input) : null;
        requests.set(String(data.requestId), { seq: row.seq, by });
        if (by !== null) messages.set(row.seq, by);
        continue;
      }
      const turnId = rowTurnId(row);
      const request = requests.get(String(data.clientRequestId));
      const by = turnId === null ? null : isCopy ? (request?.by ?? null) : turnWriter(turnId);
      if (turnId === null || by === null) continue;
      if (!turns.has(turnId)) turns.set(turnId, by);
      if (request !== undefined) messages.set(request.seq, by);
    }
  }
  return { turns, messages };
}
