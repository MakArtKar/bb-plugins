// Keeps copies of teammates' threads in this bb.
//
// Two halves with the database between them. `pull` brings an author's records
// here. `pump` shows them: it sends the mirror thread one message per turn, and
// the mirror agent fetches that turn's records through `fetch`. One turn at a
// time per mirror, in the author's order.

import { randomBytes } from "node:crypto";
import { splitPeer } from "../plugin/teams.ts";
import {
  METHODS,
  listThreadsResultSchema,
  readRecordsResultSchema,
  threadStatusResultSchema,
  turnWriter,
  type GoneReason,
  type MirrorFetchParams,
  type MirrorFetchResult,
  type SharedRecord,
  type SharedThread,
} from "../shared/wire.ts";
import type { MirrorHost } from "./host.ts";
import type { Mirror, MirrorStore, NextTurn, Replay } from "./store.ts";

/** Turns this bb's user writes in teammates' threads (turns/writer.ts). */
export interface OwnTurns {
  /** The message typed here that opened this turn, while the mirror does not show it yet. */
  held(turnId: string): { key: string } | null;
  /** The mirror has shown everything before this turn: its message may go now. */
  reached(key: string): void;
  /** A typed message reached the mirror agent. */
  typed(mirror: Mirror, message: { requestId: string; text: string }): { key: string; turnId: string | null } | { refused: string };
  /** The mirror agent has started to show the turn. */
  shown(key: string): void;
  /** The user pressed Stop in the mirror while their own turn ran or waited. */
  stopped(key: string): void;
}

/** A teammate in one of this bb's teams; `id` is the peer id. */
export interface Peer {
  id: string;
  name: string;
  online: boolean;
  teamName: string | null;
}

export interface EngineDeps {
  store: MirrorStore;
  host: MirrorHost;
  own: OwnTurns;
  /** Ask a member's Relay. */
  request(memberId: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  member(memberId: string): Peer | null;
  /** Teammates who are online, without this bb's own member. */
  online(): Peer[];
  onChange(): void;
  log(level: "info" | "warn", message: string, data?: Record<string, unknown>): void;
  now?: () => number;
}

/** A turn sent to the mirror agent that it has not asked about for this long is sent again. */
export const STALE_REPLAY_MS = 30 * 60_000;
/** How long the mirror agent waits for an author who went offline in the middle of a turn. */
export const AUTHOR_GONE_MS = 2 * 60_000;
const ANSWER_CHARS = 2 * 1024 * 1024;
const STOP_CHECK_MS = 1_500;

export function mirrorTitle(thread: SharedThread): string {
  return thread.title ?? "Untitled thread";
}

function newReplayId(): string {
  return `rp_${randomBytes(9).toString("hex")}`;
}

const NOTHING: Omit<MirrorFetchResult, "status"> = {
  rootTurnId: null,
  inputRequestId: null,
  records: [],
  lastSeq: 0,
  hasMore: false,
  message: null,
};

export class MirrorEngine {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly pulls = new Map<string, { again: boolean; done: Promise<void> }>();
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Typed messages the mirror agent waits for a turn for: by mirror thread. */
  private readonly waitingTyped = new Map<string, { key: string; requestId: string }>();
  /** Typed messages whose turn in the mirror is over; a question about one may still arrive. */
  private readonly endedTyped = new Set<string>();
  /** When a member was last seen online. */
  private readonly lastOnline = new Map<string, number>();
  private readonly deps: EngineDeps;
  private readonly now: () => number;

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  // ---- state helpers ---------------------------------------------------------------

  private static key(mirror: { memberId: string; sourceId: string }): string {
    return `${mirror.memberId}/${mirror.sourceId}`;
  }

  /** Reads, changes and saves in one go, so parallel work on one mirror loses nothing. */
  private update(memberId: string, sourceId: string, change: (mirror: Mirror) => void): Mirror | null {
    const mirror = this.deps.store.get(memberId, sourceId);
    if (mirror === null) return null;
    change(mirror);
    this.deps.store.save(mirror);
    return mirror;
  }

  private locked<T>(mirror: { memberId: string; sourceId: string }, task: () => Promise<T>): Promise<T> {
    const key = MirrorEngine.key(mirror);
    const run = (this.locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(task);
    this.locks.set(key, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.locks.get(key) === run) this.locks.delete(key);
      });
    return run;
  }

  /** Work in flight, so a thread bb has just made is recorded before the database closes. */
  async settle(timeoutMs: number): Promise<void> {
    await Promise.race([
      Promise.allSettled([...this.locks.values()]),
      new Promise((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }

  private wake(mirror: { memberId: string; sourceId: string }): void {
    for (const resume of this.waiters.get(MirrorEngine.key(mirror)) ?? []) resume();
  }

  /** Something about this mirror's own turns changed: look again. */
  poke(mirrorId: string): void {
    const mirror = this.deps.store.byThread(mirrorId);
    if (mirror === null) return;
    this.wake(mirror);
    this.pumpSoon(mirror);
  }

  private waitForNews(mirror: Mirror, ms: number): Promise<void> {
    const key = MirrorEngine.key(mirror);
    return new Promise((resolve) => {
      const set = this.waiters.get(key) ?? new Set();
      const done = (): void => {
        clearTimeout(timer);
        set.delete(done);
        if (set.size === 0 && this.waiters.get(key) === set) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
      this.waiters.set(key, set);
    });
  }

  // ---- what the authors have -----------------------------------------------------------

  async syncAll(everything: boolean): Promise<void> {
    await Promise.all(this.deps.online().map((member) => this.syncMember(member.id, everything)));
  }

  /** Compare a teammate's list with the copies here. `everything` also reads threads that look unchanged. */
  async syncMember(memberId: string, everything: boolean): Promise<void> {
    try {
      const { threads } = listThreadsResultSchema.parse(await this.deps.request(memberId, METHODS.listThreads, {}));
      const listed = new Set(threads.map((thread) => thread.id));
      for (const thread of threads) {
        const before = this.deps.store.get(memberId, thread.id);
        await this.seen(memberId, thread);
        if (everything || before === null || before.pulledSeq === 0 || before.thread.updatedAt !== thread.updatedAt) await this.pull(memberId, thread.id);
        else this.pumpSoon({ memberId, sourceId: thread.id });
      }
      const missing = this.deps.store.all(memberId).filter((mirror) => mirror.state !== "gone" && !listed.has(mirror.sourceId));
      for (let start = 0; start < missing.length; start += 500) {
        const threadIds = missing.slice(start, start + 500).map((mirror) => mirror.sourceId);
        const { statuses } = threadStatusResultSchema.parse(await this.deps.request(memberId, METHODS.threadStatus, { threadIds }));
        for (const id of threadIds) {
          const status = statuses[id];
          if (status !== undefined && status !== "active") await this.left(memberId, id, status);
        }
      }
    } catch (error) {
      this.deps.log("warn", "could not read a teammate's threads", { member: memberId, error: String(error) });
    }
    this.deps.onChange();
  }

  /** The author's Relay said that a thread changed. */
  async changed(memberId: string, sourceId: string, thread: SharedThread | null, reason: GoneReason | undefined): Promise<void> {
    if (thread === null) return this.left(memberId, sourceId, reason ?? "unshared");
    await this.seen(memberId, thread);
    await this.pull(memberId, sourceId);
  }

  /** The author shares this thread and it stands like this. */
  private async seen(memberId: string, thread: SharedThread): Promise<void> {
    const { store, host } = this.deps;
    const known = store.get(memberId, thread.id);
    if (known === null) {
      store.save({
        memberId,
        sourceId: thread.id,
        mirrorId: null,
        thread,
        title: null,
        state: "active",
        pulledSeq: 0,
        shownStart: 0,
        shownEnd: 0,
        replay: null,
        shownEarly: [],
        resume: null,
      });
      return;
    }
    const wasWritable = JSON.stringify([known.thread.visibility, known.thread.writeBlocked]);
    this.update(memberId, thread.id, (mirror) => {
      mirror.thread = thread;
    });
    if (known.state === "archived") {
      await this.locked(known, async () => {
        const mirror = store.get(memberId, thread.id)!;
        if (mirror.state !== "archived") return;
        const state = mirror.mirrorId === null ? "idle" : await host.state(mirror.mirrorId);
        if (state === "archived") await host.unarchive(mirror.mirrorId!);
        this.update(memberId, thread.id, (next) => {
          next.state = state === "missing" ? "gone" : "active";
        });
      });
    }
    const title = mirrorTitle(thread);
    if (known.mirrorId !== null && known.title !== title && known.state !== "gone") {
      const { mirrorId } = known;
      await host.rename(mirrorId, title).then(
        () => void this.update(memberId, thread.id, (mirror) => (mirror.title = title)),
        (error: unknown) => this.deps.log("warn", "could not rename a copy", { thread: mirrorId, error: String(error) }),
      );
    }
    if (JSON.stringify([thread.visibility, thread.writeBlocked]) !== wasWritable) this.deps.onChange();
  }

  /** The author archived, hid or deleted the thread: do the same to the copy. */
  private left(memberId: string, sourceId: string, reason: GoneReason): Promise<void> {
    return this.locked({ memberId, sourceId }, async () => {
      const { store, host } = this.deps;
      const mirror = store.get(memberId, sourceId);
      if (mirror === null || mirror.state === "gone") return;
      if (reason === "deleted") {
        this.update(memberId, sourceId, (next) => {
          next.state = "gone";
          next.replay = null;
          next.resume = null;
        });
        store.dropRecords(memberId, sourceId);
        if (mirror.mirrorId !== null && (await host.state(mirror.mirrorId)) !== "missing") await host.remove(mirror.mirrorId);
      } else if (mirror.state === "active") {
        if (mirror.mirrorId !== null) {
          const state = await host.state(mirror.mirrorId);
          if (state === "archived") return; // the user archived it here on their own: it stays theirs
          if (state !== "missing") await host.archive(mirror.mirrorId);
        }
        this.update(memberId, sourceId, (next) => {
          next.state = "archived";
        });
      }
      this.wake(mirror);
      this.deps.onChange();
    }).catch((error: unknown) => this.deps.log("warn", "could not follow the author", { member: memberId, thread: sourceId, error: String(error) }));
  }

  /** The user deleted a copy: it is never made again. */
  deletedHere(mirrorId: string): void {
    const mirror = this.deps.store.byThread(mirrorId);
    if (mirror === null || mirror.state === "gone") return;
    this.update(mirror.memberId, mirror.sourceId, (next) => {
      next.state = "gone";
      next.replay = null;
      next.resume = null;
    });
    this.deps.store.dropRecords(mirror.memberId, mirror.sourceId);
  }

  // ---- bringing records here --------------------------------------------------------------

  pull(memberId: string, sourceId: string): Promise<void> {
    const key = `${memberId}/${sourceId}`;
    const running = this.pulls.get(key);
    if (running !== undefined) {
      running.again = true;
      return running.done;
    }
    const entry = { again: false, done: Promise.resolve() };
    entry.done = (async () => {
      try {
        do {
          entry.again = false;
          await this.pullNow(memberId, sourceId);
        } while (entry.again);
      } catch (error) {
        this.deps.log("warn", "could not read a teammate's thread", { member: memberId, thread: sourceId, error: String(error) });
      } finally {
        this.pulls.delete(key);
      }
    })();
    this.pulls.set(key, entry);
    return entry.done;
  }

  private async pullNow(memberId: string, sourceId: string): Promise<void> {
    const { store } = this.deps;
    for (;;) {
      const mirror = store.get(memberId, sourceId);
      if (mirror === null || mirror.state !== "active") return;
      const answer = await this.deps.request(memberId, METHODS.readRecords, { threadId: sourceId, afterSeq: mirror.pulledSeq, limit: 1000 }, 60_000);
      const { records, lastSeq, hasMore } = readRecordsResultSchema.parse(answer);
      store.addRecords(memberId, sourceId, records);
      this.update(memberId, sourceId, (next) => {
        next.pulledSeq = Math.max(next.pulledSeq, lastSeq);
      });
      if (records.length > 0) {
        this.wake(mirror);
        this.pumpSoon(mirror);
      }
      if (!hasMore || lastSeq <= mirror.pulledSeq) break;
    }
    this.pumpSoon({ memberId, sourceId });
  }

  // ---- showing turns -------------------------------------------------------------------------

  private pumpSoon(mirror: { memberId: string; sourceId: string }): void {
    void this.locked(mirror, () => this.pump(mirror.memberId, mirror.sourceId)).catch((error: unknown) =>
      this.deps.log("warn", "could not show a teammate's turn", { member: mirror.memberId, thread: mirror.sourceId, error: String(error) }),
    );
  }

  private async pump(memberId: string, sourceId: string): Promise<void> {
    const { store, host, own } = this.deps;
    let mirror = store.get(memberId, sourceId);
    if (mirror === null || mirror.state !== "active") return;
    if (mirror.replay !== null) {
      if (this.now() - Math.max(mirror.replay.sentAt, mirror.replay.askedAt ?? 0) < STALE_REPLAY_MS) return;
      mirror = this.putBack(mirror, mirror.replay)!;
    }
    if (mirror.resume !== null && store.isShown(mirror, mirror.resume.rootTurnId, mirror.resume.fromSeq)) {
      mirror = this.update(memberId, sourceId, (current) => {
        current.shownEnd = Math.max(current.shownEnd, store.endOfTurn(memberId, sourceId, current.resume!.rootTurnId)!);
        current.resume = null;
      })!;
    }
    const { resume } = mirror;
    let next: NextTurn | null;
    if (resume === null) {
      next = store.nextTurn(mirror);
      if (next === null) return;
      const held = own.held(next.turnId);
      if (held !== null) {
        own.reached(held.key);
        return;
      }
    } else {
      next = { turnId: resume.rootTurnId, startSeq: resume.startSeq, inputRequestId: null, text: "", ended: false };
    }
    if (mirror.mirrorId !== null) {
      const state = await host.state(mirror.mirrorId);
      if (state === "missing") {
        this.deletedHere(mirror.mirrorId);
        return;
      }
      if (state === "archived") return; // archived here: paused until it is brought back
    }
    const turn = next;
    const replay: Replay = {
      id: newReplayId(),
      rootTurnId: turn.turnId,
      startSeq: turn.startSeq,
      fromSeq: resume?.fromSeq ?? mirror.shownEnd,
      inputRequestId: turn.inputRequestId,
      sentAt: this.now(),
      askedAt: null,
      askedSeq: resume?.fromSeq ?? mirror.shownEnd,
      typedKey: null,
      typedRequest: null,
      early: false,
    };
    const { shownStart } = mirror;
    // Saved before it is sent: a turn shown twice is worse than one shown late.
    this.update(memberId, sourceId, (current) => {
      current.replay = replay;
      current.resume = null;
      current.shownStart = Math.max(current.shownStart, turn.startSeq);
    });
    // The marker names the writer by the hub's member id, like the turn ids do.
    const message = { text: turn.text, replayId: replay.id, by: turnWriter(turn.turnId) ?? splitPeer(memberId).member };
    try {
      if (mirror.mirrorId !== null) {
        await host.send(mirror.mirrorId, message);
        return;
      }
      const member = this.deps.member(memberId) ?? { id: memberId, name: splitPeer(memberId).member, teamName: null };
      const title = mirrorTitle(mirror.thread);
      const projectId = await host.projectFor(member);
      const mirrorId = await host.spawn({ projectId, title, message, metadata: { member: memberId, source: sourceId } });
      this.update(memberId, sourceId, (current) => {
        current.mirrorId = mirrorId;
        current.title = title;
      });
      this.deps.onChange();
    } catch (error) {
      this.update(memberId, sourceId, (current) => {
        if (current.replay?.id !== replay.id) return;
        current.replay = null;
        current.resume = resume;
        current.shownStart = shownStart;
      });
      throw error;
    }
  }

  /** The mirror agent did not finish this turn: show the rest in a later one. */
  private putBack(mirror: Mirror, replay: Replay): Mirror | null {
    return this.update(mirror.memberId, mirror.sourceId, (current) => {
      if (current.replay?.id !== replay.id) return;
      current.replay = null;
      if (replay.askedAt === null && replay.typedKey === null) {
        // Never opened: send the message again.
        if (current.shownStart === replay.startSeq) current.shownStart = replay.startSeq - 1;
      } else {
        current.resume = { rootTurnId: replay.rootTurnId, startSeq: replay.startSeq, fromSeq: replay.askedSeq };
      }
    });
  }

  /** The turn needs no more showing: shown to its end, or stopped by the user. */
  private finished(mirror: Mirror, replay: Replay): void {
    const { store } = this.deps;
    this.typedOver(replay.typedRequest);
    const end = store.endOfTurn(mirror.memberId, mirror.sourceId, replay.rootTurnId) ?? replay.startSeq;
    this.update(mirror.memberId, mirror.sourceId, (current) => {
      if (current.replay?.id !== replay.id) return;
      current.replay = null;
      if (replay.early) {
        current.shownEarly = [...current.shownEarly, replay.rootTurnId].slice(-50);
        return;
      }
      current.shownEnd = Math.max(current.shownEnd, end);
      store.prune(mirror.memberId, mirror.sourceId, current.shownEnd);
    });
    this.pumpSoon(mirror);
  }

  private typedOver(requestId: string | null): void {
    if (requestId === null) return;
    this.endedTyped.add(requestId);
    if (this.endedTyped.size > 500) this.endedTyped.delete(this.endedTyped.values().next().value!);
  }

  // ---- the mirror agent's questions ----------------------------------------------------------

  async fetch(input: MirrorFetchParams, threadId: string): Promise<MirrorFetchResult> {
    const params = { waitMs: 0, first: false, ...input };
    const deadline = this.now() + params.waitMs;
    for (;;) {
      const result = this.look(params, threadId);
      if (result.status !== "waiting") return result;
      const left = deadline - this.now();
      if (left <= 0) return result;
      const mirror = this.mirrorOf(params, threadId);
      if (mirror === null) return result;
      await this.waitForNews(mirror, Math.min(left, 5_000));
    }
  }

  private mirrorOf(params: { replayId: string | null }, threadId: string): Mirror | null {
    const { store } = this.deps;
    const mirror = params.replayId === null ? store.byThread(threadId) : store.byReplay(params.replayId);
    // The first turn of a new mirror starts before spawn() has returned its id.
    return mirror !== null && (mirror.mirrorId === null || mirror.mirrorId === threadId) ? mirror : null;
  }

  private look(params: MirrorFetchParams & { first: boolean }, threadId: string): MirrorFetchResult {
    const mirror = this.mirrorOf(params, threadId);
    if (mirror === null) return { ...NOTHING, status: "unknown" };
    let { replay } = mirror;
    let { first } = params;
    if (params.replayId === null) {
      if (params.typed === undefined || this.endedTyped.has(params.typed.requestId)) return { ...NOTHING, status: "unknown" };
    }
    if (params.replayId === null && replay?.typedRequest !== params.typed!.requestId) {
      const opened = this.openTyped(mirror, params.typed!);
      if ("status" in opened) return opened;
      replay = opened;
      first = true;
    }
    if (replay === null) return { ...NOTHING, status: "unknown" };
    return this.serve(mirror, replay, params.afterSeq, first);
  }

  /** A message typed in the mirror: find the turn the author gave it. */
  private openTyped(mirror: Mirror, message: { requestId: string; text: string }): Replay | MirrorFetchResult {
    const { store, own } = this.deps;
    if (mirror.state !== "active") return { ...NOTHING, status: "refused", message: "This thread is not shared with you any more." };
    const mine = own.typed(mirror, message);
    if ("refused" in mine) return { ...NOTHING, status: "refused", message: mine.refused };
    const turn = mine.turnId === null ? null : store.turn(mirror, mine.turnId);
    if (turn === null) {
      if (this.isGone(mirror.memberId)) return { ...NOTHING, status: "refused", message: "The author's bb went offline. Send the message again later." };
      this.waitingTyped.set(mirror.mirrorId!, { key: mine.key, requestId: message.requestId });
      return { ...NOTHING, status: "waiting" };
    }
    const early = store.nextTurn(mirror)?.turnId !== turn.turnId;
    const fromSeq = early ? turn.startSeq - 1 : mirror.shownEnd;
    const replay: Replay = {
      id: newReplayId(),
      rootTurnId: turn.turnId,
      startSeq: turn.startSeq,
      fromSeq,
      inputRequestId: turn.inputRequestId,
      sentAt: this.now(),
      askedAt: this.now(),
      askedSeq: fromSeq,
      typedKey: mine.key,
      typedRequest: message.requestId,
      early,
    };
    this.waitingTyped.delete(mirror.mirrorId!);
    // A marker turn may still be on its way to the mirror; it is behind this one now.
    if (mirror.replay !== null) this.putBack(mirror, mirror.replay);
    this.update(mirror.memberId, mirror.sourceId, (current) => {
      current.replay = replay;
      if (!early) current.shownStart = turn.startSeq;
    });
    own.shown(mine.key);
    return replay;
  }

  private isGone(memberId: string): boolean {
    if (this.deps.member(memberId)?.online === true) {
      this.lastOnline.set(memberId, this.now());
      return false;
    }
    const since = this.lastOnline.get(memberId);
    if (since === undefined) {
      this.lastOnline.set(memberId, this.now());
      return false;
    }
    return this.now() - since > AUTHOR_GONE_MS;
  }

  private serve(mirror: Mirror, replay: Replay, asked: number, first: boolean): MirrorFetchResult {
    const { store } = this.deps;
    const { memberId, sourceId } = mirror;
    // The agent's own position may be past this turn (or zero after a restart).
    const afterSeq = first ? Math.min(Math.max(asked, replay.fromSeq), Math.max(replay.fromSeq, replay.startSeq - 1)) : Math.max(asked, replay.fromSeq);
    const answer = { ...NOTHING, rootTurnId: replay.rootTurnId, inputRequestId: replay.inputRequestId, lastSeq: afterSeq };
    this.update(memberId, sourceId, (current) => {
      if (current.replay?.id === replay.id) current.replay = { ...current.replay, askedAt: this.now(), askedSeq: afterSeq };
    });
    const end = store.endOfTurn(memberId, sourceId, replay.rootTurnId);
    const page = store.records(memberId, sourceId, afterSeq, 500);
    const records: SharedRecord[] = [];
    let chars = 0;
    for (const record of page) {
      if (end !== null && record.seq > end) break;
      const size = JSON.stringify(record.data).length;
      if (records.length > 0 && chars + size > ANSWER_CHARS) break;
      records.push(record);
      chars += size;
    }
    const lastSeq = records[records.length - 1]?.seq ?? afterSeq;
    if (end !== null && lastSeq >= end) {
      this.finished(mirror, replay);
      return records.length === 0 ? { ...answer, status: "end" } : { ...answer, status: "ok", records, lastSeq };
    }
    if (records.length > 0) return { ...answer, status: "ok", records, lastSeq, hasMore: true };
    if (this.isGone(memberId)) {
      this.putBack(mirror, { ...replay, askedAt: this.now(), askedSeq: afterSeq });
      return { ...answer, status: "end" };
    }
    return { ...answer, status: "waiting" };
  }

  // ---- what happens in the mirror threads ---------------------------------------------------------

  /** A mirror thread stopped working. Usually its turn was shown; otherwise the user pressed Stop, or bb restarted. */
  async settled(mirrorId: string, interruptedBy: () => Promise<string | null>): Promise<void> {
    const before = this.deps.store.byThread(mirrorId);
    if (before === null) return;
    const waiting = this.waitingTyped.get(mirrorId);
    if (waiting === undefined && (before.replay === null || before.replay.askedAt === null)) {
      this.pumpSoon(before);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, STOP_CHECK_MS));
    if ((await this.deps.host.state(mirrorId)) !== "idle") return;
    if (waiting !== undefined && this.waitingTyped.get(mirrorId) === waiting) {
      // Stopped before the author gave it a turn.
      this.waitingTyped.delete(mirrorId);
      this.typedOver(waiting.requestId);
      this.deps.own.stopped(waiting.key);
    }
    const mirror = this.deps.store.byThread(mirrorId);
    if (mirror === null || mirror.replay === null || mirror.replay.id !== before.replay?.id) return;
    const { replay } = mirror;
    if ((await interruptedBy()) === "manual-stop") {
      if (replay.typedKey !== null) this.deps.own.stopped(replay.typedKey);
      this.finished(mirror, replay);
    } else {
      this.typedOver(replay.typedRequest);
      this.putBack(mirror, replay);
      this.pumpSoon(mirror);
    }
  }

  /** bb started: turns that were being shown when it stopped go on in new ones. */
  async afterRestart(): Promise<void> {
    for (const mirror of this.deps.store.all()) {
      if (mirror.replay === null || mirror.state !== "active") continue;
      if (mirror.mirrorId !== null && (await this.deps.host.state(mirror.mirrorId)) === "active") continue;
      if (mirror.mirrorId === null || mirror.replay.askedAt !== null) this.putBack(mirror, mirror.replay);
    }
  }
}
