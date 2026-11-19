// Node reservations: which bb thread may launch on a node. Pure functions;
// server.ts keeps the list in plugin storage.
import { z } from "zod";

export const reservationSchema = z.object({
  node: z.string(),
  /** bb thread that holds the node; null for a reservation made outside a thread. */
  threadId: z.string().nullable(),
  note: z.string(),
  /** When this holder first reserved the node. */
  since: z.string(),
  expiresAt: z.string(),
  /** "queue": handed out by the wait queue with a short grace to start. */
  source: z.enum(["cli", "queue"]),
});
export type Reservation = z.infer<typeof reservationSchema>;

/**
 * What the last polls say about a node, as far as a reservation cares:
 * - "running": a fresh reading shows GPU processes of the holder account;
 * - "quiet": every fresh reading listed the GPU processes and none is the account's;
 * - "gone": no running job of a monitored account holds the node, and every host answered;
 * - "unknown": anything else (host down or paused, node or process list not read).
 */
export type NodeState = "running" | "quiet" | "gone" | "unknown";

/** A reservation that nobody could check for this long after its end is dropped anyway. */
export const UNCHECKED_DAYS = 7;

/**
 * A reservation holds its node until `expiresAt`. After that it holds while
 * the node still runs GPU processes of the holder account (taken to be the
 * reserving thread's: the node cannot tell threads apart), and, for up to
 * UNCHECKED_DAYS, while nobody can tell. A reading that shows no such
 * process, or that the node left the board, ends it.
 */
export function isLive(reservation: Reservation, state: NodeState, now: number): boolean {
  const expires = Date.parse(reservation.expiresAt);
  if (now < expires || state === "running") return true;
  return state === "unknown" && now - expires < UNCHECKED_DAYS * 86_400_000;
}

export type ReserveResult =
  | { ok: true; list: Reservation[]; reservation: Reservation; renewed: boolean }
  | { ok: false; holder: Reservation };

/**
 * Reserve `node` for a thread. Fails when another holder's live reservation
 * exists; the same holder renews (new expiry, `since` kept).
 */
export function reserve(
  list: Reservation[],
  request: { node: string; threadId: string | null; note: string; hours: number; source: Reservation["source"]; now: number },
  stateOf: (node: string) => NodeState,
): ReserveResult {
  const current = list.find((entry) => entry.node === request.node);
  const held = current !== undefined && isLive(current, stateOf(request.node), request.now) ? current : null;
  if (held && held.threadId !== request.threadId) return { ok: false, holder: held };
  const reservation: Reservation = {
    node: request.node,
    threadId: request.threadId,
    note: request.note === "" && held ? held.note : request.note,
    since: held?.since ?? new Date(request.now).toISOString(),
    expiresAt: new Date(request.now + request.hours * 3600_000).toISOString(),
    source: request.source,
  };
  return {
    ok: true,
    list: [...list.filter((entry) => entry.node !== request.node), reservation],
    reservation,
    renewed: held !== null,
  };
}

export type ReleaseResult =
  | { ok: true; list: Reservation[]; released: Reservation }
  | { ok: false; holder: Reservation | null };

/**
 * Release `node`. A thread releases only its own reservation unless `force`;
 * a caller outside any thread (the user in a terminal) releases any.
 */
export function release(
  list: Reservation[],
  node: string,
  by: { threadId: string | null; force: boolean },
): ReleaseResult {
  const current = list.find((entry) => entry.node === node);
  if (!current) return { ok: false, holder: null };
  if (!by.force && by.threadId !== null && current.threadId !== by.threadId) return { ok: false, holder: current };
  return { ok: true, list: list.filter((entry) => entry.node !== node), released: current };
}

/** Split the list into reservations that still hold and those to drop. */
export function prune(
  list: Reservation[],
  stateOf: (node: string) => NodeState,
  now: number,
): { kept: Reservation[]; dropped: Reservation[] } {
  const kept: Reservation[] = [];
  const dropped: Reservation[] = [];
  for (const entry of list) (isLive(entry, stateOf(entry.node), now) ? kept : dropped).push(entry);
  return { kept, dropped };
}
