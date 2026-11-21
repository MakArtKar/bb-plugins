// Ids and payloads shared by server.ts and app.tsx. Plain types only: zod is
// not shimmed, so the frontend must not import the server's schemas.

/** Realtime channel for changes of edited messages. */
export const UPDATES_CHANNEL = "updates";

/** Mention provider id of the pill that tells the thread's agent about edits. */
export const MENTION_PROVIDER = "edits";

/** Where one assistant message stands. */
export interface EditedMessage {
  threadId: string;
  rowId: string;
  /** The edited Markdown, or null when the message has no edits (reverted). */
  text: string | null;
  /** Edit steps applied so far. */
  versions: number;
  /** The edit chat that made the latest step, if any. */
  forkId: string | null;
  /** The latest step's summary from the agent. */
  summary: string | null;
}

export type UpdatePayload = { kind: "message"; message: EditedMessage };

/** Checks a realtime payload's shape; realtime data is untrusted. */
export function parseUpdate(payload: unknown): UpdatePayload | null {
  if (!payload || typeof payload !== "object") return null;
  const update = payload as Record<string, unknown>;
  if (update.kind !== "message" || !update.message || typeof update.message !== "object") return null;
  const message = update.message as Record<string, unknown>;
  if (typeof message.threadId !== "string" || typeof message.rowId !== "string") return null;
  if (typeof message.versions !== "number") return null;
  return {
    kind: "message",
    message: {
      threadId: message.threadId,
      rowId: message.rowId,
      text: typeof message.text === "string" ? message.text : null,
      versions: message.versions,
      forkId: typeof message.forkId === "string" ? message.forkId : null,
      summary: typeof message.summary === "string" ? message.summary : null,
    },
  };
}
