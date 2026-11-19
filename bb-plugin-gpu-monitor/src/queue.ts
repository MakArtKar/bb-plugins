// The wait queue: threads that asked for a node when none was free. Pure
// functions; server.ts keeps the entries in plugin storage and sends the
// hand-off messages.
import { z } from "zod";
import { describeGpus, describeHolder, kindMatches, type BoardNode } from "./board";

/** How long a node handed out by the queue stays reserved for the thread to start. */
export const GRACE_MINUTES = 30;

export const waitEntrySchema = z.object({
  id: z.string(),
  /** The thread to message when a node is reserved for it. */
  threadId: z.string(),
  /** Least number of GPUs the node must have. */
  gpus: z.number(),
  /** Part of the GPU model name (a100, h100); null for any. */
  kind: z.string().nullable(),
  /** SSH aliases to take nodes from; null for any. */
  hosts: z.array(z.string()).nullable(),
  /** Least time the holder job must still have. */
  minHours: z.number().nullable(),
  /** What the thread wants to start; repeated in the hand-off message. */
  note: z.string(),
  createdAt: z.string(),
  /** Hand-off messages that could not be delivered so far. */
  failures: z.number(),
  /** After a failed hand-off: no new attempt before this time. */
  retryAt: z.string().nullable(),
  /** The node whose hand-off message is on its way; null otherwise. */
  offered: z.string().nullable(),
});
export type WaitEntry = z.infer<typeof waitEntrySchema>;

/** A hand-off that could not be delivered is tried again after this long, three times in all. */
export const RETRY_MINUTES = 5;
export const MAX_FAILURES = 3;

/** A free node that satisfies the entry. A plain machine has no holder and no time limit. */
export function nodeMatches(entry: WaitEntry, node: BoardNode, now: number): boolean {
  return (
    node.free &&
    node.gpusSeen >= entry.gpus &&
    kindMatches(node, entry.kind) &&
    (entry.hosts === null || entry.hosts.includes(node.alias)) &&
    (entry.minHours === null ||
      node.holder === null ||
      (node.holderEndsAt !== null && Date.parse(node.holderEndsAt) - now >= entry.minHours * 3600_000))
  );
}

/**
 * Give free nodes to waiting entries, first come first served. Each node goes
 * to one entry; an entry gets the smallest node that fits, and among equals
 * the one whose holder lasts longest. An entry whose hand-off is on its way,
 * or failed less than RETRY_MINUTES ago, waits for the next round.
 */
export function assignNodes(
  queue: WaitEntry[],
  nodes: BoardNode[],
  now: number,
): Array<{ entry: WaitEntry; node: BoardNode }> {
  const taken = new Set<string>();
  const end = (node: BoardNode) => (node.holderEndsAt === null ? Number.MAX_SAFE_INTEGER : Date.parse(node.holderEndsAt));
  const assigned: Array<{ entry: WaitEntry; node: BoardNode }> = [];
  for (const entry of [...queue].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (entry.offered !== null || (entry.retryAt !== null && Date.parse(entry.retryAt) > now)) continue;
    const node = nodes
      .filter((candidate) => !taken.has(candidate.node) && nodeMatches(entry, candidate, now))
      .sort((a, b) => a.gpusSeen - b.gpusSeen || end(b) - end(a))[0];
    if (!node) continue;
    taken.add(node.node);
    assigned.push({ entry, node });
  }
  return assigned;
}

/** The one message a waiting thread gets. */
export function handoffMessage(node: BoardNode, entry: WaitEntry): string {
  return `[gpu-monitor] ${node.node} (${describeGpus(node)}, ${describeHolder(node)}) is free and reserved for you for ${GRACE_MINUTES} min. ${entry.note}`.trim();
}

/** What the entry asks for: `8+ GPUs, a100, on dresden-alpha, holder 24+ h`. */
export function describeWait(entry: WaitEntry): string {
  return [
    `${entry.gpus}+ GPU${entry.gpus === 1 ? "" : "s"}`,
    entry.kind,
    entry.hosts ? `on ${entry.hosts.join(", ")}` : null,
    entry.minHours !== null ? `holder ${entry.minHours}+ h` : null,
  ]
    .filter(Boolean)
    .join(", ");
}
