// Ids and payloads shared by server.ts and app.tsx. Plain types only: zod is
// not shimmed, so the frontend must not import the server's schemas.

/** Where a rewrite of one assistant message stands. */
export type RewriteStatus =
  /** The message is still being written; the rewrite starts when the turn ends. */
  | "waiting"
  | "queued"
  | "running"
  | "done"
  /** Too short to rewrite, or not an assistant message. */
  | "skipped"
  | "error";

export interface RewriteItem {
  rowId: string;
  status: RewriteStatus;
  /** The rewrite so far while running, the whole rewrite when done. */
  text: string | null;
  error: string | null;
}

/** Realtime channel for rewrite progress and the per-thread switch. */
export const UPDATES_CHANNEL = "updates";

export type UpdatePayload =
  | { threadId: string; kind: "item"; item: RewriteItem }
  | { threadId: string; kind: "enabled"; enabled: boolean };

/**
 * Timeline row ids of assistant messages look like
 * `<threadId>:assistant:kind:assistant|turn:…|item:…`. The DOM id of a row
 * nested in a work summary has a prefix before that part, so the key is the
 * id from the marker on. Returns null for rows that are not assistant
 * messages of `threadId`.
 */
export function assistantRowKey(rowId: string, threadId: string): string | null {
  const marker = `${threadId}:assistant:`;
  const index = rowId.indexOf(marker);
  return index < 0 ? null : rowId.slice(index);
}
