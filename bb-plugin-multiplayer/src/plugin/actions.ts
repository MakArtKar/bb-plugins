// What a person can do with the plugin, for the command line and the app.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Mirror } from "../mirror/store.ts";
import type { EventsReader } from "../share/feed.ts";
import { METHODS, MIRROR_PROVIDER_ID, listThreadsResultSchema, readRecordsResultSchema, turnWriter, type SharedRecord, type SharedThread, type Visibility } from "../shared/wire.ts";
import { threadWriters } from "../turns/authors.ts";
import { pastTurns, type PastTurns } from "../turns/transcript.ts";
import type { Relay } from "./relay.ts";
import { eventsReader } from "./sdk.ts";
import { peerId, splitPeer, teammateOf } from "./teams.ts";

export interface TeammateThread {
  /** The peer id: `<team>:<member>`. */
  memberId: string;
  member: string;
  team: string | null;
  thread: SharedThread;
  /** The copy in this bb, once it has one. */
  copyId: string | null;
}

export interface ThreadInfo {
  /** own: mine. copy: a teammate's. other: neither (hidden threads, not joined). */
  kind: "own" | "copy" | "other";
  visibility: Visibility;
  /** In at least one team. */
  joined: boolean;
  team: { key: string; name: string } | null;
  /** Why teammates cannot write in it, or why I cannot write in a copy. */
  writeBlocked: string | null;
  author: string | null;
  authorOnline: boolean;
}

export interface Authors {
  /** Show names: at least two people wrote here. */
  labelled: boolean;
  /** Who wrote what is not listed. */
  fallback: string;
  turns: Record<string, string>;
  /** By the seq of the message. */
  messages: Record<string, string>;
}

/** Records in memory, readable like bb's own history. */
export function recordsReader(records: readonly SharedRecord[]): EventsReader {
  return {
    async list({ threadId: _, afterSeq = -1, beforeSeq = Infinity, order = "asc", limit = 100, types }) {
      const found = records
        .filter((record) => record.seq > afterSeq && record.seq < beforeSeq && (types === undefined || types.includes(record.type)))
        .map((record) => ({
          seq: record.seq,
          type: record.type,
          scope: record.turnId === null ? { kind: "thread" } : { kind: "turn", turnId: record.turnId },
          data: record.data,
        }));
      return (order === "desc" ? found.reverse() : found).slice(0, limit);
    },
  };
}

export class Actions {
  private readonly bb: BbPluginApi;
  private readonly relay: Relay;

  constructor(options: { bb: BbPluginApi; relay: Relay }) {
    this.bb = options.bb;
    this.relay = options.relay;
  }

  async sync(): Promise<void> {
    await this.relay.engine.syncAll(true);
  }

  /** Teammates' shared threads as their bbs list them now, plus the copies of those who are offline. */
  async teammateThreads(): Promise<TeammateThread[]> {
    const { relay } = this;
    const out: TeammateThread[] = [];
    await Promise.all(
      relay.onlinePeers().map(async (member) => {
        const { threads } = listThreadsResultSchema.parse(await relay.ask(member.id, METHODS.listThreads, {}));
        for (const thread of threads) {
          out.push({ memberId: member.id, member: member.name, team: member.teamName, thread, copyId: relay.store.get(member.id, thread.id)?.mirrorId ?? null });
        }
      }),
    );
    for (const mirror of relay.store.all()) {
      if (mirror.state !== "active" || relay.isOnline(mirror.memberId)) continue;
      const team = relay.teamName(splitPeer(mirror.memberId).team);
      out.push({ memberId: mirror.memberId, member: relay.name(mirror.memberId), team, thread: mirror.thread, copyId: mirror.mirrorId });
    }
    return out.sort((a, b) => a.member.localeCompare(b.member) || b.thread.updatedAt - a.thread.updatedAt);
  }

  /** A teammate's thread by its own id or by the id of its copy. */
  find(threadId: string): Mirror | null {
    return this.relay.store.byThread(threadId) ?? this.relay.store.all().find((mirror) => mirror.sourceId === threadId) ?? null;
  }

  async read(mirror: Mirror, maxChars: number): Promise<PastTurns & { name(turnId: string): string }> {
    const { relay } = this;
    const { memberId, sourceId } = mirror;
    const records: SharedRecord[] = [];
    for (let afterSeq = 0; ; ) {
      const page = readRecordsResultSchema.parse(await relay.ask(memberId, METHODS.readRecords, { threadId: sourceId, afterSeq }, 60_000));
      records.push(...page.records);
      if (!page.hasMore || page.lastSeq <= afterSeq) break;
      afterSeq = page.lastSeq;
    }
    const past = await pastTurns(recordsReader(records), sourceId, { maxChars });
    return { ...past, name: (turnId) => relay.name(teammateOf(memberId, turnWriter(turnId) ?? splitPeer(memberId).member)) };
  }

  async threadInfo(threadId: string): Promise<ThreadInfo> {
    const { relay } = this;
    const joined = relay.book.list().length > 0;
    const teamOf = (key: string | null) => {
      const name = key === null ? null : relay.teamName(key);
      return key === null || name === null ? null : { key, name };
    };
    const mirror = relay.store.byThread(threadId);
    if (mirror !== null) {
      return {
        kind: "copy",
        visibility: mirror.state === "active" ? mirror.thread.visibility : "hidden",
        joined,
        team: teamOf(splitPeer(mirror.memberId).team),
        writeBlocked: mirror.thread.writeBlocked,
        author: relay.name(mirror.memberId),
        authorOnline: relay.isOnline(mirror.memberId),
      };
    }
    const { visibility, canShare, team } = await relay.sharing.visibility(threadId);
    const shared = visibility === "hidden" || team === null ? null : await relay.sharing.shared(threadId, team);
    return {
      kind: canShare ? "own" : "other",
      visibility,
      joined,
      team: canShare ? teamOf(team) : null,
      writeBlocked: shared?.writeBlocked ?? null,
      author: null,
      authorOnline: false,
    };
  }

  async authors(threadId: string): Promise<Authors> {
    const { relay } = this;
    const none: Authors = { labelled: false, fallback: "", turns: {}, messages: {} };
    const thread = await this.bb.sdk.threads.get({ threadId });
    const isCopy = thread.providerId === MIRROR_PROVIDER_ID;
    if (!isCopy && !relay.desk.hasForeignTurns(threadId, thread.sourceThreadId)) return none;
    const { turns, messages } = await threadWriters(eventsReader(this.bb.sdk), threadId, isCopy);
    const mirror = isCopy ? relay.store.byThread(threadId) : null;
    // Writers are hub member ids of the thread's team.
    const team = mirror !== null ? splitPeer(mirror.memberId).team : await relay.threadTeam(threadId);
    const me = team === null ? "" : splitPeer(relay.myPeer(team) ?? "").member;
    const name = (by: string): string => (team === null ? by : relay.name(peerId(team, by)));
    // In my own thread every unmarked turn is mine. In a copy the author wrote at least one.
    const people = new Set([...turns.values(), mirror === null ? me : splitPeer(mirror.memberId).member]);
    if (isCopy && relay.writer.hasWritten(threadId)) people.add(me);
    return {
      // A copy always says whose it is; my own thread only once someone else wrote in it.
      labelled: isCopy || people.size > 1,
      fallback: (team === null ? null : relay.myName(team)) ?? "You",
      turns: Object.fromEntries([...turns].map(([turnId, by]) => [turnId, name(by)])),
      messages: Object.fromEntries([...messages].map(([seq, by]) => [String(seq), name(by)])),
    };
  }
}
