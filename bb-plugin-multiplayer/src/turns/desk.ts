// The author's side of a turn written by a teammate.
//
// One turn at a time per thread. A teammate asks for a turn; the desk opens it
// when the thread is free, writes what the teammate's agent sends, and closes
// it. While a teammate's turn runs, the author's own messages wait.

import { randomBytes } from "node:crypto";
import { HubRequestError } from "../../hub/client.ts";
import type { SqlDatabase } from "../plugin/db.ts";
import { DELTA_TYPES, isRecord, rowTurnId } from "../shared/records.ts";
import type { AuthorSdk } from "../share/sharing.ts";
import { METHODS, canWrite, foreignTurnId, type AppendTurnParams, type SharedRecord, type SharedThread, type TurnTicket } from "../shared/wire.ts";
import { CoreEventsError, type CoreEvent } from "./core-events.ts";

export interface DeskDeps {
  sdk: AuthorSdk;
  db: SqlDatabase;
  core: { append(threadId: string, events: readonly CoreEvent[]): Promise<void>; ready(): Promise<boolean> };
  /** The thread as the asker's team sees it; null when that team does not. */
  shared(threadId: string, asker: string): Promise<SharedThread | null>;
  /** The writer part of the asker's turn ids in this thread (see foreignTurnId). */
  writerTag(threadId: string, asker: string): Promise<string>;
  /** Ask a member's Relay (the writer of a turn). Members are peers: `<team>:<member>`. */
  request(memberId: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  isOnline(memberId: string): boolean;
  /** Messages held by the dispatch hook may go now. */
  release(): void;
  log(level: "info" | "warn", message: string, data?: Record<string, unknown>): void;
  now?: () => number;
}

interface Ticket {
  key: string;
  threadId: string;
  memberId: string;
  text: string;
  at: number;
}

interface OpenTurn {
  key: string;
  threadId: string;
  memberId: string;
  turnId: string;
  providerThreadId: string;
  /** The author's agent has not moved since this point, so forks and edits after this turn start here. */
  checkpoint: string | null;
  batch: number;
  heardAt: number;
  /** The writer is done, but bb has not taken the end of the turn yet. */
  ending?: { status: "completed" | "failed" | "interrupted"; error?: string };
}

/** A writer that says nothing for this long is gone (it sends an empty batch every 20 s). */
export const SILENCE_MS = 75_000;
/** After the author's message was let through, bb needs a moment to mark the thread active. */
const STARTING_MS = 4_000;

const CHILD_ONLY = new Set(["turn/started", "turn/completed"]);
/** What a teammate's agent may add to the thread. Usage and context counters stay with the agent they describe. */
const APPENDABLE = new Set(["turn/started", "turn/completed", "item/started", "item/completed", ...DELTA_TYPES]);

function shortId(prefix: string): string {
  const alphabet = "23456789abcdefghijkmnpqrstuvwxyz";
  return `${prefix}${[...randomBytes(10)].map((byte) => alphabet[byte % alphabet.length]).join("")}`;
}

export class TurnDesk {
  private readonly queue = new Map<string, Ticket[]>();
  private readonly turns = new Map<string, OpenTurn>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** The author's message a held-back dispatch belongs to: thread -> when it was first held. */
  private readonly authorWaiting = new Map<string, number>();
  private readonly authorStarting = new Map<string, number>();
  private readonly deps: DeskDeps;
  private readonly now: () => number;

  constructor(deps: DeskDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    for (const row of deps.db.prepare("SELECT json FROM desk_turns").all() as Array<{ json: string }>) {
      const turn = JSON.parse(row.json) as OpenTurn;
      this.turns.set(turn.threadId, { ...turn, heardAt: this.now() });
    }
  }

  private locked<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(threadId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.locks.set(threadId, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.locks.get(threadId) === run) this.locks.delete(threadId);
      });
    return run;
  }

  private save(turn: OpenTurn): void {
    this.deps.db
      .prepare("INSERT INTO desk_turns (thread_id, key, json) VALUES (?, ?, ?) ON CONFLICT (thread_id) DO UPDATE SET key = excluded.key, json = excluded.json")
      .run(turn.threadId, turn.key, JSON.stringify(turn));
  }

  private forget(turn: OpenTurn): void {
    this.turns.delete(turn.threadId);
    this.deps.db.prepare("DELETE FROM desk_turns WHERE thread_id = ?").run(turn.threadId);
  }

  /** Whether a teammate has ever written in this thread, or in the one it was forked from. */
  hasForeignTurns(threadId: string, forkedFrom: string | null): boolean {
    const known = (id: string): boolean => this.deps.db.prepare("SELECT 1 FROM written_threads WHERE thread_id = ?").get(id) !== undefined;
    if (known(threadId)) return true;
    if (forkedFrom === null || !known(forkedFrom)) return false;
    this.markWritten(threadId); // so that forks of this fork know it too
    return true;
  }

  private markWritten(threadId: string): void {
    this.deps.db.prepare("INSERT OR IGNORE INTO written_threads (thread_id) VALUES (?)").run(threadId);
  }

  runningTurn(threadId: string): { memberId: string; turnId: string } | null {
    return this.turns.get(threadId) ?? null;
  }

  // ---- teammates' requests -------------------------------------------------------

  async requestTurn(memberId: string, params: { key: string; threadId: string; text: string }): Promise<TurnTicket> {
    const shared = await this.deps.shared(params.threadId, memberId);
    if (shared === null) throw new HubRequestError("not_found", "This thread is not shared any more");
    if (!canWrite(shared)) throw new HubRequestError("read_only", shared.writeBlocked ?? "This thread is read-only");
    return this.locked(params.threadId, async () => {
      const open = this.turns.get(params.threadId);
      if (open?.key === params.key) return { state: "granted", turnId: open.turnId };
      const queue = this.queue.get(params.threadId) ?? [];
      const known = queue.find((ticket) => ticket.key === params.key);
      if (known === undefined) {
        queue.push({ ...params, memberId, at: this.now() });
        this.queue.set(params.threadId, queue);
      } else {
        known.text = params.text;
      }
      if (queue[0]!.key === params.key && (await this.isFree(params.threadId, queue[0]!))) {
        return { state: "granted", turnId: await this.open(queue.shift()!) };
      }
      return { state: "queued", ahead: queue.findIndex((ticket) => ticket.key === params.key) };
    });
  }

  async cancelTurn(memberId: string, key: string): Promise<void> {
    for (const [threadId, queue] of this.queue) {
      const left = queue.filter((ticket) => ticket.key !== key || ticket.memberId !== memberId);
      if (left.length !== queue.length) this.queue.set(threadId, left);
    }
    for (const turn of [...this.turns.values()]) {
      if (turn.key === key && turn.memberId === memberId) await this.locked(turn.threadId, () => this.close(turn, "interrupted"));
    }
  }

  async appendTurn(memberId: string, params: AppendTurnParams): Promise<{ state: "running" | "over" }> {
    const known = [...this.turns.values()].find((turn) => turn.key === params.key && turn.memberId === memberId);
    if (known === undefined) return { state: "over" };
    return this.locked(known.threadId, async () => {
      const turn = this.turns.get(known.threadId);
      if (turn === undefined || turn.key !== params.key) return { state: "over" };
      turn.heardAt = this.now();
      if (params.batch > turn.batch) {
        await this.write(turn, params.records);
        turn.batch = params.batch;
        if (params.done !== undefined) turn.ending = params.done;
        if (params.records.length > 0 || params.done !== undefined) this.save(turn);
      }
      if (turn.ending === undefined) return { state: "running" };
      await this.close(turn, turn.ending.status, turn.ending.error);
      return { state: "over" };
    });
  }

  // ---- opening, writing, closing ----------------------------------------------------

  private async isFree(threadId: string, ticket: Ticket): Promise<boolean> {
    if (this.turns.has(threadId)) return false;
    const heldSince = this.authorWaiting.get(threadId);
    if (heldSince !== undefined && heldSince < ticket.at) return false;
    const starting = this.authorStarting.get(threadId);
    if (starting !== undefined && this.now() - starting < STARTING_MS) return false;
    const thread = await this.deps.sdk.threads.get({ threadId });
    return (thread.status === "idle" || thread.status === "error") && (await this.deps.core.ready());
  }

  private async latest(threadId: string, type: string, wanted: (data: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown> | null> {
    const rows = await this.deps.sdk.threads.events.list({ threadId, order: "desc", limit: 50, types: [type] });
    for (const row of rows) if (isRecord(row.data) && wanted(row.data)) return row.data;
    return null;
  }

  private async open(ticket: Ticket): Promise<string> {
    const { threadId } = ticket;
    const [request, identity, completed] = await Promise.all([
      this.latest(threadId, "client/turn/requested", (data) => data.execution !== undefined),
      this.latest(threadId, "thread/identity"),
      this.latest(threadId, "turn/completed", (data) => typeof data.providerCheckpointId === "string"),
    ]);
    if (request === null || typeof identity?.providerThreadId !== "string") {
      throw new HubRequestError("not_started", "The author's agent has not answered in this thread yet");
    }
    const turn: OpenTurn = {
      key: ticket.key,
      threadId,
      memberId: ticket.memberId,
      // Turn ids travel to every team of the thread: they carry the writer, named with the thread.
      turnId: foreignTurnId(await this.deps.writerTag(threadId, ticket.memberId), shortId("")),
      providerThreadId: identity.providerThreadId,
      checkpoint: (completed?.providerCheckpointId as string | undefined) ?? null,
      batch: 0,
      heardAt: this.now(),
    };
    const requestId = shortId("creq_");
    const scope = { kind: "turn", turnId: turn.turnId } as const;
    const { providerThreadId } = turn;
    // Saved first: if bb stops between the two, the turn is closed on the next start.
    this.turns.set(threadId, turn);
    this.save(turn);
    this.markWritten(threadId);
    try {
      await this.deps.core.append(threadId, [
        {
          type: "client/turn/requested",
          threadId,
          scope: { kind: "thread" },
          direction: "outbound",
          requestId,
          source: "tell",
          initiator: "user",
          senderThreadId: null,
          ...(request.senderUserId === undefined ? {} : { senderUserId: request.senderUserId }),
          input: [{ type: "text", text: ticket.text, mentions: [] }],
          target: { kind: "new-turn" },
          request: { method: "turn/start", params: {} },
          execution: request.execution,
        },
        { type: "turn/started", threadId, scope, providerThreadId },
        { type: "turn/input/accepted", threadId, scope, providerThreadId, clientRequestId: requestId },
      ]);
    } catch (error) {
      this.forget(turn);
      throw error;
    }
    this.deps.log("info", "a teammate's turn started", { thread: threadId, member: ticket.memberId });
    return turn.turnId;
  }

  private toCoreEvent(turn: OpenTurn, record: SharedRecord): CoreEvent | null {
    if (!APPENDABLE.has(record.type)) return null;
    const isRoot = record.turnId === turn.turnId;
    if (record.turnId === null || (CHILD_ONLY.has(record.type) && isRoot)) return null;
    return {
      ...record.data,
      type: record.type,
      threadId: turn.threadId,
      scope: { kind: "turn", turnId: record.turnId },
      providerThreadId: turn.providerThreadId,
    };
  }

  private async write(turn: OpenTurn, records: readonly SharedRecord[]): Promise<void> {
    const events = records.map((record) => this.toCoreEvent(turn, record)).filter((event) => event !== null);
    if (events.length === 0) return;
    try {
      await this.deps.core.append(turn.threadId, events);
    } catch (error) {
      if (!(error instanceof CoreEventsError) || !error.message.includes("HTTP 400")) throw error;
      // One record this bb does not understand (a newer bb wrote it) must not cost the rest of the answer.
      for (const event of events) {
        await this.deps.core.append(turn.threadId, [event]).catch((reason: unknown) =>
          this.deps.log("warn", "left out a record of a teammate's turn", { type: event.type, error: String(reason).slice(0, 300) }),
        );
      }
    }
  }

  private async close(turn: OpenTurn, status: "completed" | "failed" | "interrupted", error?: string): Promise<void> {
    if (this.turns.get(turn.threadId) !== turn) return;
    if (!(await this.isClosed(turn))) {
      await this.deps.core.append(turn.threadId, [
        {
          type: "turn/completed",
          threadId: turn.threadId,
          scope: { kind: "turn", turnId: turn.turnId },
          providerThreadId: turn.providerThreadId,
          status,
          ...(error === undefined || status === "completed" ? {} : { error: { message: error } }),
          ...(turn.checkpoint === null ? {} : { providerCheckpointId: turn.checkpoint }),
        },
      ]);
    }
    this.forget(turn);
    this.deps.release();
    setTimeout(() => void this.next(turn.threadId), 400).unref();
  }

  /** bb closed the turn itself: the author pressed Stop, or bb restarted. */
  private async isClosed(turn: OpenTurn): Promise<boolean> {
    const rows = await this.deps.sdk.threads.events.list({ threadId: turn.threadId, order: "desc", limit: 20, types: ["turn/completed"] });
    return rows.some((row) => rowTurnId(row) === turn.turnId);
  }

  // ---- what happens in the author's thread --------------------------------------------

  /**
   * May the author's message go to their agent now? A reason to wait, or null.
   * `heldSince` is when bb queued the message; null on its first attempt.
   */
  authorMessage(threadId: string, heldSince: number | null): { memberId: string } | null {
    const turn = this.turns.get(threadId);
    const [next] = this.queue.get(threadId) ?? [];
    if (turn !== undefined) {
      if (!this.authorWaiting.has(threadId)) this.authorWaiting.set(threadId, heldSince ?? this.now());
      return { memberId: turn.memberId };
    }
    const since = this.authorWaiting.get(threadId) ?? heldSince;
    if (next !== undefined && since !== null && next.at < since && this.deps.isOnline(next.memberId)) return { memberId: next.memberId };
    return null;
  }

  /** The author's message went through the hook. */
  authorSent(threadId: string): void {
    this.authorWaiting.delete(threadId);
    this.authorStarting.set(threadId, this.now());
  }

  authorCancelled(threadId: string): void {
    this.authorWaiting.delete(threadId);
    void this.next(threadId);
  }

  /** The thread stopped working: its turn ended, or someone pressed Stop. */
  async threadSettled(threadId: string): Promise<void> {
    this.authorStarting.delete(threadId);
    const turn = this.turns.get(threadId);
    if (turn !== undefined) await this.dropIfClosed(turn);
    // Let bb send the author's own queued message first, if there is one.
    setTimeout(() => void this.next(threadId), 600).unref();
  }

  /** bb closed the turn itself: the thread is free, and the writer's agent has nothing to write to. */
  private dropIfClosed(turn: OpenTurn): Promise<void> {
    return this.locked(turn.threadId, async () => {
      if (this.turns.get(turn.threadId) !== turn || !(await this.isClosed(turn))) return;
      this.forget(turn);
      this.deps.log("info", "a teammate's turn was stopped", { thread: turn.threadId, member: turn.memberId });
      void this.deps.request(turn.memberId, METHODS.stopTurn, { key: turn.key }, 10_000).catch(() => undefined);
      this.deps.release();
    });
  }

  /** Give the thread to the next teammate in line, if it is free. */
  private async next(threadId: string): Promise<void> {
    await this.locked(threadId, async () => {
      const queue = this.queue.get(threadId) ?? [];
      while (queue.length > 0 && !this.deps.isOnline(queue[0]!.memberId)) queue.shift(); // asks again when it is back
      const [ticket] = queue;
      if (ticket === undefined) {
        this.queue.delete(threadId);
        return;
      }
      if (!(await this.isFree(threadId, ticket))) return;
      queue.shift();
      let turnId: string;
      try {
        turnId = await this.open(ticket);
      } catch (error) {
        this.deps.log("warn", "could not open a teammate's turn", { thread: threadId, error: String(error) });
        return;
      }
      try {
        await this.deps.request(ticket.memberId, METHODS.turnGranted, { key: ticket.key, turnId }, 15_000);
      } catch {
        const turn = this.turns.get(threadId);
        if (turn !== undefined) await this.close(turn, "interrupted");
      }
    }).catch((error: unknown) => this.deps.log("warn", "could not pass the thread on", { thread: threadId, error: String(error) }));
  }

  /** Every few seconds: let go of turns bb closed, finish turns that could not be closed, give up on writers that went silent, retry the queues. */
  async tick(name: (memberId: string) => string): Promise<void> {
    for (const turn of [...this.turns.values()]) {
      // bb may have closed it while this plugin was not running.
      await this.dropIfClosed(turn).catch(() => undefined);
      if (this.turns.get(turn.threadId) !== turn) continue;
      if (turn.ending === undefined && this.now() - turn.heardAt < SILENCE_MS) continue;
      const { status, error } = turn.ending ?? { status: "failed", error: `${name(turn.memberId)}'s bb went offline before the answer was finished.` };
      await this.locked(turn.threadId, () => this.close(turn, status, error)).catch((error: unknown) =>
        this.deps.log("warn", "could not close a turn", { thread: turn.threadId, error: String(error) }),
      );
    }
    for (const threadId of [...this.queue.keys()]) await this.next(threadId);
  }
}
