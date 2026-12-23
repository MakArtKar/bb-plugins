// What Relays say to each other through the hub. The hub only routes these
// frames and never looks inside.

import { z } from "zod";

export const PLUGIN_ID = "multiplayer";
export const MIRROR_PROVIDER_ID = "multiplayer-mirror";
export const MIRROR_MODEL_ID = "mirror";
export const MIRROR_FETCH_TOOL = "mirror_fetch";
export const FOREIGN_EXTENSION_KIND = "multiplayer/foreign";

/** Requests to one member's Relay. */
export const METHODS = {
  // To the thread's author.
  listThreads: "team.threads.list",
  readRecords: "team.thread.events",
  threadStatus: "team.threads.status",
  requestTurn: "team.turn.request",
  cancelTurn: "team.turn.cancel",
  appendTurn: "team.turn.append",
  // From the author to the writer of a turn.
  turnGranted: "team.turn.granted",
  stopTurn: "team.turn.stop",
} as const;

/** Events to every online member. */
export const EVENTS = {
  threadChanged: "team.thread.changed",
  threadsReset: "team.threads.reset",
} as const;

export const visibilitySchema = z.enum(["hidden", "read-only", "public"]);
export type Visibility = z.infer<typeof visibilitySchema>;

export const sharedThreadSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().nullable(),
  status: z.string(),
  projectName: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  visibility: z.enum(["read-only", "public"]),
  /** Why teammates cannot write although the thread is public; null when they can. */
  writeBlocked: z.string().nullable().default(null),
  /**
   * Names of the people who wrote in it, by the writer part of their turn ids.
   * A thread can be shared with several teams, so a copy cannot look every
   * writer up among its own team.
   */
  writers: z.record(z.string(), z.string().max(120)).default({}),
});
export type SharedThread = z.infer<typeof sharedThreadSchema>;

export function canWrite(thread: SharedThread): boolean {
  return thread.visibility === "public" && thread.writeBlocked === null;
}

/** One record of a shared thread: a bb thread event, trimmed and masked. */
export const sharedRecordSchema = z.object({
  seq: z.number().int().nonnegative(),
  type: z.string(),
  /** Null for a record that belongs to the thread rather than a turn. */
  turnId: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
});
export type SharedRecord = z.infer<typeof sharedRecordSchema>;

export const listThreadsResultSchema = z.object({ threads: z.array(sharedThreadSchema) });
export type ListThreadsResult = z.infer<typeof listThreadsResultSchema>;

export const readRecordsParamsSchema = z.object({
  threadId: z.string().min(1).max(128),
  afterSeq: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(2000).default(1000),
});
export type ReadRecordsParams = z.input<typeof readRecordsParamsSchema>;

export const readRecordsResultSchema = z.object({
  records: z.array(sharedRecordSchema),
  /** The last seq looked at; the next read starts after it. */
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type ReadRecordsResult = z.infer<typeof readRecordsResultSchema>;

export const goneReasonSchema = z.enum(["archived", "deleted", "unshared"]);
export type GoneReason = z.infer<typeof goneReasonSchema>;
export type ThreadStanding = "active" | GoneReason;

export const threadStatusParamsSchema = z.object({ threadIds: z.array(z.string().min(1).max(128)).max(500) });
export const threadStatusResultSchema = z.object({
  statuses: z.record(z.string(), z.enum(["active", "archived", "deleted", "unshared"])),
});

export const threadChangedEventSchema = z.object({
  type: z.literal(EVENTS.threadChanged),
  threadId: z.string().min(1).max(128),
  /** The thread as it stands now; null when it left the shared list. */
  thread: sharedThreadSchema.nullable(),
  reason: goneReasonSchema.optional(),
});
export type ThreadChangedEvent = z.infer<typeof threadChangedEventSchema>;

// ---- writing in a teammate's thread ------------------------------------------

const turnKeySchema = z.string().min(1).max(80);

export const requestTurnParamsSchema = z.object({
  key: turnKeySchema,
  threadId: z.string().min(1).max(128),
  text: z.string().max(200_000),
});

/** The author's answer: the turn is open, or it waits for `ahead` others. */
export const turnTicketSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("granted"), turnId: z.string() }),
  z.object({ state: z.literal("queued"), ahead: z.number().int().nonnegative() }),
  z.object({ state: z.literal("over") }),
]);
export type TurnTicket = z.infer<typeof turnTicketSchema>;

export const turnGrantedParamsSchema = z.object({ key: turnKeySchema, turnId: z.string().min(1).max(200) });
export const turnKeyParamsSchema = z.object({ key: turnKeySchema });

export const appendTurnParamsSchema = z.object({
  key: turnKeySchema,
  /** Counts up from 1, so a batch sent twice is written once. An old number with no records says "still here". */
  batch: z.number().int().nonnegative(),
  records: z.array(sharedRecordSchema).max(2000),
  done: z
    .object({
      status: z.enum(["completed", "failed", "interrupted"]),
      error: z.string().max(4000).optional(),
    })
    .optional(),
});
export type AppendTurnParams = z.infer<typeof appendTurnParamsSchema>;
export const appendTurnResultSchema = z.object({ state: z.enum(["running", "over"]) });

// ---- who wrote a turn ----------------------------------------------------------

const TURN_ID = /^mpt_([a-z0-9][a-z0-9-]*)_[a-z0-9]+$/u;

/**
 * A teammate's turn in the author's thread carries its writer in the turn id,
 * so copies and forks keep it. The writer part is the writer's hub member id,
 * or that id with a number when two teams of the thread both have it.
 */
export function foreignTurnId(writer: string, random: string): string {
  return `mpt_${writer}_${random}`;
}

export function turnWriter(turnId: string): string | null {
  return TURN_ID.exec(turnId)?.[1] ?? null;
}

// ---- the mirror agent's data channel ---------------------------------------------

/** What Relay puts into a mirror message, hidden from people: which turn to replay and who wrote it. */
export function replayMarker(replayId: string, by: string): string {
  return `<multiplayer-replay id="${replayId}" by="${by}"/>`;
}

export function parseReplayMarker(text: string): { replayId: string; by: string } | null {
  const match = /^<multiplayer-replay id="([A-Za-z0-9_-]{1,80})" by="([a-z0-9-]{1,64})"\/>$/u.exec(text.trim());
  return match === null ? null : { replayId: match[1]!, by: match[2]! };
}

export const mirrorFetchParamsSchema = z.object({
  /** Null for a message typed in the mirror: its turn is the one this bb asked the author for. */
  replayId: z.string().min(1).max(80).nullable(),
  /** The typed message and bb's id for it, when replayId is null. */
  typed: z.object({ requestId: z.string().min(1).max(200), text: z.string() }).optional(),
  afterSeq: z.number().int().nonnegative(),
  first: z.boolean().default(false),
  waitMs: z.number().int().min(0).max(20_000).default(0),
});
export type MirrorFetchParams = z.input<typeof mirrorFetchParamsSchema>;

export const mirrorFetchResultSchema = z.object({
  /**
   * ok: records follow. waiting: nothing yet, ask again. end: stop here (the
   * rest comes in a later turn). unknown: no such turn any more. refused: the
   * typed message cannot be sent; `message` says why.
   */
  status: z.enum(["ok", "waiting", "end", "unknown", "refused"]),
  rootTurnId: z.string().nullable(),
  /** The request that opened the turn; the mirror's own message already shows its text. */
  inputRequestId: z.string().nullable(),
  records: z.array(sharedRecordSchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  message: z.string().nullable(),
});
export type MirrorFetchResult = z.infer<typeof mirrorFetchResultSchema>;
