// Golden round trip: persisted source rows -> TurnReplayer deltas -> bb's own
// delta assembler -> items, compared with the source items.

import { threadDeltaSchema, type ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createDeltaAssembler } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { TurnReplayer, type CarriedItem } from "../../src/mirror/replay.ts";
import { rowToRecord, type ThreadEventRow } from "../../src/shared/records.ts";
import type { SharedRecord } from "../../src/shared/wire.ts";

export function toRecords(rows: readonly ThreadEventRow[]): SharedRecord[] {
  return rows.map(rowToRecord).filter((record) => record !== null);
}

export interface RootTurn {
  turnId: string;
  inputRequestId: string | null;
}

export function rootTurns(events: readonly SharedRecord[]): RootTurn[] {
  const turns: RootTurn[] = [];
  for (const event of events) {
    if (event.type === "turn/started" && event.turnId !== null && event.data.parentToolCallId === undefined) {
      turns.push({ turnId: event.turnId, inputRequestId: null });
    }
    if (event.type === "turn/input/accepted") {
      const turn = turns.find((candidate) => candidate.turnId === event.turnId);
      if (turn !== undefined && turn.inputRequestId === null) {
        turn.inputRequestId = String(event.data.clientRequestId);
      }
    }
  }
  return turns;
}

export interface RoundTrip {
  deltas: ThreadDelta[];
  invalid: Array<{ delta: unknown; issues: unknown }>;
  assembled: Array<{ type: string; scope?: unknown; item?: Record<string, unknown> } & Record<string, unknown>>;
}

/** Replay every root turn of a thread, `chunk` events at a time. */
export function roundTrip(rows: readonly ThreadEventRow[], chunk = Number.POSITIVE_INFINITY): RoundTrip {
  const events = toRecords(rows);
  const assembler = experimental_createDeltaAssembler({ providerId: "multiplayer-mirror", textDeltaFlushMs: 0 });
  const deltas: ThreadDelta[] = [];
  const invalid: RoundTrip["invalid"] = [];
  const assembled: RoundTrip["assembled"] = [];
  const threadId = "thr_mirror_test";
  const emit = (batch: ThreadDelta[]) => {
    for (const delta of batch) {
      const parsed = threadDeltaSchema.safeParse(delta);
      if (!parsed.success) invalid.push({ delta, issues: parsed.error.issues });
    }
    deltas.push(...batch);
    assembled.push(...(assembler.assemble({ threadId, deltas: batch }) as unknown as RoundTrip["assembled"]));
  };
  emit([{ kind: "session.reset" }]);
  // Like the bridge session: each replay continues from where the previous
  // one stopped and inherits its still-open background items.
  let cursor = 0;
  let carried: CarriedItem[] = [];
  rootTurns(events).forEach((turn, index) => {
    emit([{ kind: "input.accepted", clientRequestId: `creq_mirrrrrrr${"23456789ab"[index % 10]}` }, { kind: "turn.open" }]);
    const replayer = new TurnReplayer({ rootTurnId: turn.turnId, inputRequestId: turn.inputRequestId, carried });
    const relevant = events.filter((event) => event.seq > cursor);
    for (let start = 0; start < relevant.length && !replayer.done; start += chunk) {
      emit(replayer.push(relevant.slice(start, start + chunk)));
    }
    if (!replayer.done) emit(replayer.abort("interrupted"));
    cursor = replayer.cursor;
    carried = replayer.carriedOut();
  });
  return { deltas, invalid, assembled };
}

/** Comparable view of an item: drop ids and fields bb mints on ingest. */
export function comparable(item: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, parentToolCallId: _parent, presentation, approvalStatus: _approval, ...rest } = item;
  const out: Record<string, unknown> = { ...rest };
  if (presentation !== undefined && typeof presentation === "object" && presentation !== null) {
    const { icon, ...labels } = presentation as Record<string, unknown>;
    out.presentation = labels;
    const glyph = (icon as { glyph?: string } | undefined)?.glyph;
    // Foreign plugin glyphs cannot resolve in the mirror; the replayer swaps them.
    out.glyph = glyph?.includes("/") ? "Puzzle" : glyph;
  }
  if (out.type === "extension") {
    out.payload = (out.payload as { payload?: unknown } | undefined)?.payload ?? out.payload;
    delete out.kind;
  }
  if (out.type === "delegation") delete out.childRef;
  return out;
}

export function completedItems(rows: ReadonlyArray<{ type: string; data?: unknown; item?: unknown }>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (row.type !== "item/completed" && row.type !== "item/delegation/completed" && row.type !== "item/backgroundTask/completed") continue;
    const item = (row.item ?? (row.data as { item?: unknown } | undefined)?.item) as Record<string, unknown> | undefined;
    if (item !== undefined) out.push(item);
  }
  return out;
}
