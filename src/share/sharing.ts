// Which of my threads teammates see, and the answers to their questions.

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
    updatePluginMetadata(args: { threadId: string; set: { visibility: string } }): Promise<unknown>;
    /** Only the threads that have any. */
    experimental_listPluginMetadata(args: { threadIds: string[] }): Promise<ReadonlyArray<{ threadId: string; metadata: Record<string, unknown> }>>;
  };
  projects: { list(): Promise<ReadonlyArray<{ id: string; name: string }>> };
}

export interface SharingDeps {
  sdk: AuthorSdk;
  /** The visibility of a thread nobody has set. */
  defaultVisibility(): Visibility;
  /** When this bb joined the team; null while it is in none. Older threads stay hidden. */
  joinedAt(): number | null;
  /** Why teammates cannot write in this thread (another machine, an unknown bb version); null when they can. */
  writeBlocked(thread: OwnThread): Promise<string | null>;
  /** Threads this plugin saw being deleted. */
  wasDeleted(threadId: string): boolean;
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

  visibilityOf(thread: OwnThread, metadata: Record<string, unknown>): Visibility {
    if (!this.canShare(thread, metadata)) return "hidden";
    const chosen = visibilitySchema.safeParse(metadata.visibility);
    if (chosen.success) return chosen.data;
    const joinedAt = this.deps.joinedAt();
    // A thread an agent started for a part of its own work is not worth a row in everyone's sidebar.
    if (joinedAt === null || thread.createdAt < joinedAt || thread.parentThreadId !== null) return "hidden";
    return this.deps.defaultVisibility();
  }

  async visibility(threadId: string): Promise<{ visibility: Visibility; canShare: boolean }> {
    const [thread, metadata] = await Promise.all([
      this.deps.sdk.threads.get({ threadId }),
      this.deps.sdk.threads.getPluginMetadata({ threadId }),
    ]);
    return { visibility: this.visibilityOf(thread, metadata), canShare: this.canShare(thread, metadata) };
  }

  async setVisibility(threadId: string, visibility: Visibility): Promise<void> {
    const { canShare } = await this.visibility(threadId);
    if (!canShare) throw new Error("This thread cannot be shared: it is a copy of a teammate's thread or a hidden one");
    await this.deps.sdk.threads.updatePluginMetadata({ threadId, set: { visibility } });
  }

  private async toShared(thread: OwnThread, visibility: Visibility, projectName: string | null): Promise<SharedThread | null> {
    if (visibility === "hidden" || thread.archivedAt !== null) return null;
    const title = threadTitle(thread);
    return {
      id: thread.id,
      title: title === null ? null : maskSecrets(title),
      status: thread.status,
      projectName,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      visibility,
      writeBlocked: visibility === "public" ? await this.deps.writeBlocked(thread) : null,
    };
  }

  private async projectNames(): Promise<Map<string, string>> {
    return new Map((await this.deps.sdk.projects.list()).map((project) => [project.id, project.name]));
  }

  async list(): Promise<SharedThread[]> {
    if (this.deps.joinedAt() === null) return [];
    const names = await this.projectNames();
    const out: SharedThread[] = [];
    for (let offset = 0; out.length < MAX_SHARED; offset += LIST_PAGE) {
      const page = await this.deps.sdk.threads.list({ archived: false, limit: LIST_PAGE, offset });
      if (page.length > 0) {
        const rows = await this.deps.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map((thread) => thread.id) });
        const metadata = new Map(rows.map((row) => [row.threadId, row.metadata]));
        for (const thread of page) {
          const shared = await this.toShared(thread, this.visibilityOf(thread, metadata.get(thread.id) ?? {}), names.get(thread.projectId) ?? null);
          if (shared !== null) out.push(shared);
        }
      }
      if (page.length < LIST_PAGE) break;
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SHARED);
  }

  /** One thread as teammates see it; null when they do not. */
  async shared(threadId: string): Promise<SharedThread | null> {
    if (this.deps.joinedAt() === null) return null;
    let thread: OwnThread;
    let metadata: Record<string, unknown>;
    try {
      [thread, metadata] = await Promise.all([
        this.deps.sdk.threads.get({ threadId }),
        this.deps.sdk.threads.getPluginMetadata({ threadId }),
      ]);
    } catch (error) {
      if ((error as { status?: unknown }).status === 404) return null;
      throw error;
    }
    const visibility = this.visibilityOf(thread, metadata);
    if (visibility === "hidden") return null;
    return this.toShared(thread, visibility, (await this.projectNames()).get(thread.projectId) ?? null);
  }

  async standings(threadIds: readonly string[]): Promise<Record<string, ThreadStanding>> {
    const out: Record<string, ThreadStanding> = {};
    for (const id of threadIds) out[id] = await this.standing(id);
    return out;
  }

  private async standing(threadId: string): Promise<ThreadStanding> {
    // "deleted" removes teammates' copies for good, so it is said only of a
    // thread seen being deleted; a thread bb does not know may be back later.
    if (this.deps.wasDeleted(threadId)) return "deleted";
    if ((await this.shared(threadId)) !== null) return "active";
    const thread = await this.deps.sdk.threads.get({ threadId }).catch(() => null);
    return thread !== null && thread.archivedAt !== null ? "archived" : "unshared";
  }

  async read(threadId: string, afterSeq: number, limit: number): Promise<ReadRecordsResult> {
    if ((await this.shared(threadId)) === null) throw new HubRequestError("not_found", "This thread is not shared");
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
