// Which of my threads teammates see, and the answers to their questions.

import { z } from "zod";
import { HubRequestError } from "../../hub/client.ts";
import { maskSecrets } from "../shared/secrets.ts";
import {
  MIRROR_PROVIDER_ID,
  visibilitySchema,
  type ReadRecordsResult,
  type SharedThread,
  type ThreadStanding,
  type Visibility,
} from "../shared/wire.ts";
import { threadWriters } from "../turns/authors.ts";
import { ThreadFeed, type EventsReader } from "./feed.ts";

/** The thread fields sharing looks at. */
export interface OwnThread {
  id: string;
  projectId: string;
  providerId: string | null;
  environmentId: string | null;
  title: string | null;
  titleFallback: string | null;
  status: string;
  visibility: string;
  parentThreadId: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** The slice of bb.sdk the author side uses. */
export interface AuthorSdk {
  threads: {
    list(args: { archived?: boolean; limit: number; offset?: number }): Promise<readonly OwnThread[]>;
    get(args: { threadId: string }): Promise<OwnThread>;
    events: EventsReader;
    getPluginMetadata(args: { threadId: string }): Promise<Record<string, unknown>>;
    updatePluginMetadata(args: { threadId: string; set: MetadataPatch }): Promise<unknown>;
    /** Only the threads that have any. */
    experimental_listPluginMetadata(args: { threadIds: string[] }): Promise<ReadonlyArray<{ threadId: string; metadata: Record<string, unknown> }>>;
  };
  projects: { list(): Promise<ReadonlyArray<{ id: string; name: string }>> };
}

/**
 * What this plugin keeps on a thread of mine. `teams` holds the choice made for
 * each team. A thread nobody set follows the defaults in one team: the one
 * `team` names, else the default team. `visibility` is that team's choice from
 * before threads could be in several teams.
 */
export type MetadataPatch = {
  visibility?: string;
  team?: string;
  teams?: Record<string, Visibility>;
  writers?: Record<string, Writer>;
};

const writerSchema = z.object({ name: z.string().max(120), peer: z.string().max(200) });
export type Writer = z.infer<typeof writerSchema>;
const teamsSchema = z.record(z.string(), z.unknown());
const writersSchema = z.record(z.string(), z.unknown());

/** The choice made for each team, without what does not parse. */
export function chosenTeams(metadata: Record<string, unknown>): Record<string, Visibility> {
  const parsed = teamsSchema.safeParse(metadata.teams);
  if (!parsed.success) return {};
  const out: Record<string, Visibility> = {};
  for (const [team, value] of Object.entries(parsed.data)) {
    const visibility = visibilitySchema.safeParse(value);
    if (visibility.success) out[team] = visibility.data;
  }
  return out;
}

/** Who wrote in the thread, by the writer part of their turn ids. */
export function knownWriters(metadata: Record<string, unknown>): Record<string, Writer> | null {
  const parsed = writersSchema.safeParse(metadata.writers);
  if (!parsed.success) return null;
  const out: Record<string, Writer> = {};
  for (const [tag, value] of Object.entries(parsed.data)) {
    const writer = writerSchema.safeParse(value);
    if (writer.success) out[tag] = writer.data;
  }
  return out;
}

const RANK: Record<Visibility, number> = { hidden: 0, "read-only": 1, public: 2 };

/** The most open of several. */
export function widest(visibilities: Iterable<Visibility>): Visibility {
  let out: Visibility = "hidden";
  for (const visibility of visibilities) if (RANK[visibility] > RANK[out]) out = visibility;
  return out;
}

export interface SharingDeps {
  sdk: AuthorSdk;
  /** The visibility of a thread nobody has set. */
  defaultVisibility(): Visibility;
  /** The team new threads go to; null when this bb is in none. */
  defaultTeam(): string | null;
  /**
   * The teams this bb is in. Threads older than the day this bb joined a team
   * stay hidden from it unless someone shares them.
   */
  teams(): ReadonlyArray<{ key: string; joinedAt: number }>;
  /** My own hub member ids, in every team: a writer never gets one of them. */
  myMemberIds(): ReadonlySet<string>;
  /** A peer's name now. */
  name(peer: string): string;
  /** Why teammates cannot write in this thread (another machine, an unknown bb version); null when they can. */
  writeBlocked(thread: OwnThread): Promise<string | null>;
  /** Threads this plugin saw being deleted. */
  wasDeleted(threadId: string): boolean;
}

/** Who sees one thread of mine. */
export interface ThreadSharing {
  canShare: boolean;
  /** The team the thread's defaults apply to. */
  home: string | null;
  /** Every team this bb is in. */
  teams: Record<string, Visibility>;
  writers: Record<string, Writer>;
}

const LIST_PAGE = 200;
const MAX_SHARED = 500;
const MAX_FEEDS = 40;

export function threadTitle(thread: { title: string | null; titleFallback: string | null }): string | null {
  const title = (thread.title ?? thread.titleFallback)?.trim();
  return title === undefined || title === "" ? null : title.slice(0, 200);
}

export class Sharing {
  private readonly feeds = new Map<string, ThreadFeed>();
  private readonly writing = new Map<string, Promise<unknown>>();
  private readonly deps: SharingDeps;

  constructor(deps: SharingDeps) {
    this.deps = deps;
  }

  /** Threads this plugin makes (mirrors, helpers) and bb's own hidden ones are never offered to the team. */
  canShare(thread: OwnThread, metadata: Record<string, unknown>): boolean {
    return (
      thread.providerId !== MIRROR_PROVIDER_ID &&
      thread.visibility === "visible" &&
      thread.deletedAt === null &&
      metadata.helper !== true
    );
  }

  /** The team a thread's defaults apply to. */
  homeOf(metadata: Record<string, unknown>): string | null {
    return typeof metadata.team === "string" ? metadata.team : this.deps.defaultTeam();
  }

  /** Who in one team sees a thread. */
  visibilityIn(thread: OwnThread, metadata: Record<string, unknown>, team: string): Visibility {
    if (!this.canShare(thread, metadata)) return "hidden";
    const entry = this.deps.teams().find((candidate) => candidate.key === team);
    if (entry === undefined) return "hidden";
    const chosen = chosenTeams(metadata)[team];
    if (chosen !== undefined) return chosen;
    if (team !== this.homeOf(metadata)) return "hidden";
    const before = visibilitySchema.safeParse(metadata.visibility);
    if (before.success) return before.data;
    // A thread an agent started for a part of its own work is not worth a row in everyone's sidebar.
    if (thread.createdAt < entry.joinedAt || thread.parentThreadId !== null) return "hidden";
    return this.deps.defaultVisibility();
  }

  private sharingOf(thread: OwnThread, metadata: Record<string, unknown>): ThreadSharing {
    const teams: Record<string, Visibility> = {};
    for (const { key } of this.deps.teams()) teams[key] = this.visibilityIn(thread, metadata, key);
    return { canShare: this.canShare(thread, metadata), home: this.homeOf(metadata), teams, writers: knownWriters(metadata) ?? {} };
  }

  private async load(threadId: string): Promise<{ thread: OwnThread; metadata: Record<string, unknown> }> {
    const [thread, metadata] = await Promise.all([this.deps.sdk.threads.get({ threadId }), this.deps.sdk.threads.getPluginMetadata({ threadId })]);
    return { thread, metadata };
  }

  async visibility(threadId: string): Promise<ThreadSharing> {
    const { thread, metadata } = await this.load(threadId);
    return this.sharingOf(thread, metadata);
  }

  /** Who in the given teams sees the thread; the other teams keep what they had. */
  async setVisibility(threadId: string, visibility: Visibility, teams: readonly string[]): Promise<void> {
    await this.serial(threadId, async () => {
      const { thread, metadata } = await this.load(threadId);
      if (!this.canShare(thread, metadata)) throw new Error("This thread cannot be shared: it is a copy of a teammate's thread or a hidden one");
      const chosen = chosenTeams(metadata);
      for (const team of teams) chosen[team] = visibility;
      await this.deps.sdk.threads.updatePluginMetadata({ threadId, set: { teams: chosen } });
    });
  }

  /**
   * The default visibility changes: threads that follow it in their team get
   * what it was, so they stay as they are. Returns how many.
   */
  async keepDefault(visibility: Visibility): Promise<number> {
    let kept = 0;
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += LIST_PAGE) {
        const page = await this.deps.sdk.threads.list({ archived, limit: LIST_PAGE, offset });
        if (page.length > 0) {
          const rows = await this.deps.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map((thread) => thread.id) });
          const metadata = new Map(rows.map((row) => [row.threadId, row.metadata]));
          for (const thread of page) {
            const data = metadata.get(thread.id) ?? {};
            const home = this.homeOf(data);
            const entry = this.deps.teams().find((candidate) => candidate.key === home);
            if (home === null || entry === undefined || !this.canShare(thread, data)) continue;
            if (chosenTeams(data)[home] !== undefined || visibilitySchema.safeParse(data.visibility).success) continue;
            if (thread.createdAt < entry.joinedAt || thread.parentThreadId !== null) continue;
            await this.setVisibility(thread.id, visibility, [home]);
            kept += 1;
          }
        }
        if (page.length < LIST_PAGE) break;
      }
    }
    return kept;
  }

  /** Give the thread a team of its own, so a new default team does not take it along. */
  async pin(threadId: string, team: string): Promise<void> {
    await this.deps.sdk.threads.updatePluginMetadata({ threadId, set: { team } });
  }

  /** Threads shared now only by following the default team; they are pinned before the default changes. */
  async following(): Promise<string[]> {
    const team = this.deps.defaultTeam();
    if (team === null) return [];
    const out: string[] = [];
    for (let offset = 0; ; offset += LIST_PAGE) {
      const page = await this.deps.sdk.threads.list({ archived: false, limit: LIST_PAGE, offset });
      if (page.length > 0) {
        const rows = await this.deps.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map((thread) => thread.id) });
        const metadata = new Map(rows.map((row) => [row.threadId, row.metadata]));
        for (const thread of page) {
          const data = metadata.get(thread.id) ?? {};
          if (typeof data.team !== "string" && chosenTeams(data)[team] === undefined && this.visibilityIn(thread, data, team) !== "hidden") out.push(thread.id);
        }
      }
      if (page.length < LIST_PAGE) return out;
    }
  }

  private async toShared(thread: OwnThread, metadata: Record<string, unknown>, visibility: Visibility, projectName: string | null): Promise<SharedThread | null> {
    if (visibility === "hidden" || thread.archivedAt !== null) return null;
    const title = threadTitle(thread);
    const writers = Object.fromEntries(Object.entries(knownWriters(metadata) ?? {}).map(([tag, writer]) => [tag, writer.name]));
    return {
      id: thread.id,
      title: title === null ? null : maskSecrets(title),
      status: thread.status,
      projectName,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      visibility,
      writeBlocked: visibility === "public" ? await this.deps.writeBlocked(thread) : null,
      writers,
    };
  }

  private async projectNames(): Promise<Map<string, string>> {
    return new Map((await this.deps.sdk.projects.list()).map((project) => [project.id, project.name]));
  }

  /** The threads one team sees. */
  async list(team: string): Promise<SharedThread[]> {
    const names = await this.projectNames();
    const out: SharedThread[] = [];
    for (let offset = 0; out.length < MAX_SHARED; offset += LIST_PAGE) {
      const page = await this.deps.sdk.threads.list({ archived: false, limit: LIST_PAGE, offset });
      if (page.length > 0) {
        const rows = await this.deps.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map((thread) => thread.id) });
        const metadata = new Map(rows.map((row) => [row.threadId, row.metadata]));
        for (const thread of page) {
          const data = metadata.get(thread.id) ?? {};
          const shared = await this.toShared(thread, data, this.visibilityIn(thread, data, team), names.get(thread.projectId) ?? null);
          if (shared !== null) out.push(shared);
        }
      }
      if (page.length < LIST_PAGE) break;
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SHARED);
  }

  /** One thread as the given team sees it; null when that team does not. */
  async shared(threadId: string, team: string): Promise<SharedThread | null> {
    return (await this.sharedIn(threadId)).find((entry) => entry.team === team)?.thread ?? null;
  }

  /** One thread as each team that sees it sees it. */
  async sharedIn(threadId: string): Promise<Array<{ team: string; thread: SharedThread }>> {
    let found: { thread: OwnThread; metadata: Record<string, unknown> };
    try {
      found = await this.load(threadId);
    } catch (error) {
      if ((error as { status?: unknown }).status === 404) return [];
      throw error;
    }
    const { thread, metadata } = found;
    const teams = this.deps.teams().map(({ key }) => ({ key, visibility: this.visibilityIn(thread, metadata, key) }));
    if (teams.every((team) => team.visibility === "hidden")) return [];
    const projectName = (await this.projectNames()).get(thread.projectId) ?? null;
    const out: Array<{ team: string; thread: SharedThread }> = [];
    for (const team of teams) {
      const shared = await this.toShared(thread, metadata, team.visibility, projectName);
      if (shared !== null) out.push({ team: team.key, thread: shared });
    }
    return out;
  }

  /**
   * The writer part of a teammate's turn ids in this thread, kept with the
   * thread together with the name, so every team's copies can name them. It
   * is the hub member id, unless another writer of the thread already has it.
   */
  async writerTag(threadId: string, peer: string): Promise<string> {
    return this.serial(threadId, async () => {
      const metadata = await this.deps.sdk.threads.getPluginMetadata({ threadId });
      const writers = knownWriters(metadata) ?? (await this.earlierWriters(threadId, metadata));
      const name = this.deps.name(peer).slice(0, 120);
      let tag = Object.keys(writers).find((candidate) => writers[candidate]!.peer === peer);
      if (tag === undefined) {
        const member = peer.slice(peer.indexOf(":") + 1).slice(0, 60);
        const taken = (candidate: string): boolean => writers[candidate] !== undefined || this.deps.myMemberIds().has(candidate);
        tag = member;
        for (let n = 2; taken(tag); n += 1) tag = `${member}-${n}`;
      } else if (writers[tag]!.name === name && metadata.writers !== undefined) {
        return tag;
      }
      writers[tag] = { name, peer };
      await this.deps.sdk.threads.updatePluginMetadata({ threadId, set: { writers } });
      return tag;
    });
  }

  /** Turns teammates wrote before writers were kept: they are of the thread's team then. */
  private async earlierWriters(threadId: string, metadata: Record<string, unknown>): Promise<Record<string, Writer>> {
    const home = this.homeOf(metadata);
    const out: Record<string, Writer> = {};
    if (home === null) return out;
    const { turns } = await threadWriters(this.deps.sdk.threads.events, threadId, false);
    for (const tag of new Set(turns.values())) {
      const peer = `${home}:${tag}`;
      out[tag] = { name: this.deps.name(peer).slice(0, 120), peer };
    }
    return out;
  }

  private serial<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const run = (this.writing.get(threadId) ?? Promise.resolve()).catch(() => undefined).then(task);
    this.writing.set(threadId, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.writing.get(threadId) === run) this.writing.delete(threadId);
      });
    return run;
  }

  async standings(threadIds: readonly string[], team: string): Promise<Record<string, ThreadStanding>> {
    const out: Record<string, ThreadStanding> = {};
    for (const id of threadIds) out[id] = await this.standing(id, team);
    return out;
  }

  private async standing(threadId: string, team: string): Promise<ThreadStanding> {
    // "deleted" removes teammates' copies for good, so it is said only of a
    // thread seen being deleted; a thread bb does not know may be back later.
    if (this.deps.wasDeleted(threadId)) return "deleted";
    if ((await this.shared(threadId, team)) !== null) return "active";
    const thread = await this.deps.sdk.threads.get({ threadId }).catch(() => null);
    return thread !== null && thread.archivedAt !== null ? "archived" : "unshared";
  }

  async read(threadId: string, team: string, afterSeq: number, limit: number): Promise<ReadRecordsResult> {
    if ((await this.shared(threadId, team)) === null) throw new HubRequestError("not_found", "This thread is not shared");
    return this.feed(threadId).read(afterSeq, limit);
  }

  private feed(threadId: string): ThreadFeed {
    const feed = this.feeds.get(threadId) ?? new ThreadFeed(this.deps.sdk.threads.events, threadId);
    this.feeds.delete(threadId);
    this.feeds.set(threadId, feed);
    if (this.feeds.size > MAX_FEEDS) this.feeds.delete(this.feeds.keys().next().value!);
    return feed;
  }

  /** bb rewrote this thread's history: read it anew. */
  historyRewritten(threadId: string): void {
    this.feeds.get(threadId)?.reset();
  }
}
