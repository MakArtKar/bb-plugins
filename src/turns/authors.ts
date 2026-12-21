// Who wrote each turn of a thread, for the name labels.

import { isRecord, rowTurnId } from "../shared/records.ts";
import { eventPages, type EventsReader } from "../share/feed.ts";
import { turnWriter } from "../shared/wire.ts";
import { markedWriter } from "./transcript.ts";

/** Turn id -> member id, for the turns the thread's own author (or, in a copy, this bb's user) did not write. */
export async function turnWriters(events: EventsReader, threadId: string, isCopy: boolean): Promise<Map<string, string>> {
  const writers = new Map<string, string>();
  const requests = new Map<string, string>();
  const types: [string, ...string[]] = isCopy ? ["client/turn/requested", "turn/input/accepted"] : ["turn/started"];
  for await (const page of eventPages(events, { threadId, afterSeq: 0, types })) {
    for (const row of page) {
      const data = isRecord(row.data) ? row.data : {};
      const turnId = rowTurnId(row);
      if (row.type === "client/turn/requested") {
        const by = markedWriter(data.input);
        if (by !== null) requests.set(String(data.requestId), by);
      } else if (row.type === "turn/input/accepted") {
        const by = requests.get(String(data.clientRequestId));
        if (turnId !== null && by !== undefined) writers.set(turnId, by);
      } else if (turnId !== null) {
        const by = turnWriter(turnId);
        if (by !== null) writers.set(turnId, by);
      }
    }
  }
  return writers;
}
