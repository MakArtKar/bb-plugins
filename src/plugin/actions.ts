// What a person can do with the plugin, for the command line and the app.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { normalizeHubUrl } from "../../hub/client.ts";
import type { Mirror } from "../mirror/store.ts";
import type { EventsReader } from "../share/feed.ts";
import { METHODS, MIRROR_PROVIDER_ID, listThreadsResultSchema, readRecordsResultSchema, turnWriter, type SharedRecord, type SharedThread, type Visibility } from "../shared/wire.ts";
import { threadWriters } from "../turns/authors.ts";
import { pastTurns, type PastTurns } from "../turns/transcript.ts";
import type { Relay, TeamStatus } from "./relay.ts";
import { eventsReader } from "./sdk.ts";

export interface TeammateThread {
  memberId: string;
  member: string;
  thread: SharedThread;
  /** The copy in this bb, once it has one. */
  copyId: string | null;
}

export interface ThreadInfo {
  /** own: mine. copy: a teammate's. other: neither (hidden threads, not joined). */
  kind: "own" | "copy" | "other";
  visibility: Visibility;
  /** Own thread: teammates can see it only while this bb is in a team. */
  joined: boolean;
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
  private readonly configure: (values: { hubUrl?: string | null; token?: string | null }) => Promise<void>;

  constructor(options: { bb: BbPluginApi; relay: Relay; configure: (values: { hubUrl?: string | null; token?: string | null }) => Promise<void> }) {
    this.bb = options.bb;
    this.relay = options.relay;
    this.configure = options.configure;
  }

  async join(hubUrl: string, token: string): Promise<TeamStatus> {
    normalizeHubUrl(hubUrl); // says what is wrong with a bad address before anything is saved
    await this.configure({ hubUrl: hubUrl.trim(), token: token.trim() });
    await this.relay.connect();
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const status = this.relay.status();
      if (status.state === "connected" || status.state === "unauthorized") return status;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return this.relay.status();
  }

  async leave(): Promise<TeamStatus> {
    await this.configure({ hubUrl: null, token: null });
    await this.relay.connect();
    return this.relay.status();
  }

  async sync(): Promise<void> {
    await this.relay.engine.syncAll(true);
  }

  /** Teammates' shared threads as their bbs list them now, plus the copies of those who are offline. */
  async teammateThreads(): Promise<TeammateThread[]> {
    const { relay } = this;
    const out: TeammateThread[] = [];
    const me = relay.me()?.id;
    await Promise.all(
      relay
        .members()
        .filter((member) => member.online && member.id !== me)
        .map(async (member) => {
          const { threads } = listThreadsResultSchema.parse(await relay.ask(member.id, METHODS.listThreads, {}));
          for (const thread of threads) {
            out.push({ memberId: member.id, member: member.name, thread, copyId: relay.store.get(member.id, thread.id)?.mirrorId ?? null });
          }
        }),
    );
    for (const mirror of relay.store.all()) {
      if (mirror.state !== "active" || relay.isOnline(mirror.memberId)) continue;
      out.push({ memberId: mirror.memberId, member: relay.name(mirror.memberId), thread: mirror.thread, copyId: mirror.mirrorId });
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
    return { ...past, name: (turnId) => relay.name(turnWriter(turnId) ?? memberId) };
  }

  async threadInfo(threadId: string): Promise<ThreadInfo> {
    const { relay } = this;
    const joined = relay.status().state !== "off";
    const mirror = relay.store.byThread(threadId);
    if (mirror !== null) {
      return {
        kind: "copy",
        visibility: mirror.state === "active" ? mirror.thread.visibility : "hidden",
        joined,
        writeBlocked: mirror.thread.writeBlocked,
        author: relay.name(mirror.memberId),
        authorOnline: relay.isOnline(mirror.memberId),
      };
    }
    const { visibility, canShare } = await relay.sharing.visibility(threadId);
    const shared = visibility === "hidden" ? null : await relay.sharing.shared(threadId);
    return { kind: canShare ? "own" : "other", visibility, joined, writeBlocked: shared?.writeBlocked ?? null, author: null, authorOnline: false };
  }

  async authors(threadId: string): Promise<Authors> {
    const { relay } = this;
    const none: Authors = { labelled: false, fallback: "", turns: {}, messages: {} };
    const thread = await this.bb.sdk.threads.get({ threadId });
    const isCopy = thread.providerId === MIRROR_PROVIDER_ID;
    if (!isCopy && !relay.desk.hasForeignTurns(threadId, thread.sourceThreadId)) return none;
    const { turns, messages } = await threadWriters(eventsReader(this.bb.sdk), threadId, isCopy);
    const me = relay.me()?.id ?? "";
    const mirror = isCopy ? relay.store.byThread(threadId) : null;
    // In my own thread every unmarked turn is mine. In a copy the author wrote at least one.
    const people = new Set([...turns.values(), mirror?.memberId ?? me]);
    if (isCopy && relay.writer.hasWritten(threadId)) people.add(me);
    return {
      labelled: people.size > 1,
      fallback: relay.me()?.name ?? "You",
      turns: Object.fromEntries([...turns].map(([turnId, by]) => [turnId, relay.name(by)])),
      messages: Object.fromEntries([...messages].map(([seq, by]) => [String(seq), relay.name(by)])),
    };
  }
}
