// Ties the parts together: the hub connection, what teammates may ask this bb,
// what this bb tells them, and the copies of their threads.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HubClient, HubRequestError, type HubConnectionState } from "../../hub/client.ts";
import type { MemberInfo } from "../../hub/protocol.ts";
import { MirrorEngine } from "../mirror/engine.ts";
import { createMirrorHost, isNotFound } from "../mirror/host.ts";
import { MirrorStore } from "../mirror/store.ts";
import { Sharing, type OwnThread } from "../share/sharing.ts";
import {
  EVENTS,
  METHODS,
  MIRROR_PROVIDER_ID,
  appendTurnParamsSchema,
  readRecordsParamsSchema,
  requestTurnParamsSchema,
  sharedThreadSchema,
  threadChangedEventSchema,
  threadStatusParamsSchema,
  turnGrantedParamsSchema,
  turnKeyParamsSchema,
  type GoneReason,
  type SharedThread,
  type Visibility,
} from "../shared/wire.ts";
import { CoreEvents, versionBlocked } from "../turns/core-events.ts";
import { TurnDesk } from "../turns/desk.ts";
import { QUESTION_RENDERER, Questions } from "../turns/questions.ts";
import { TurnWriter } from "../turns/writer.ts";
import { createAgentThreads } from "./helpers.ts";
import type { SqlDatabase } from "./db.ts";
import { authorSdk } from "./sdk.ts";

export interface RelaySettings {
  hubUrl: string;
  token: string;
  defaultVisibility: Visibility;
  agentProvider: string;
  agentModel: string;
}

export interface TeamStatus {
  state: HubConnectionState | "off";
  detail: string | null;
  hubName: string | null;
  hubUrl: string | null;
  me: MemberInfo | null;
  members: MemberInfo[];
}

/** The question itself is a step of the turn, so the form leaves no row of its own. */
const ANSWERED_ROW = { label: { pending: "Your agent asks", completed: "You answered" }, icon: { glyph: "MessageQuestion" }, suppress: true } as const;
const JOINED_AT = "joined-at";
const TICK_MS = 5_000;
const LIST_EVERY_MS = 60_000;
const ANNOUNCE_MS = 200;

export class Relay {
  readonly store: MirrorStore;
  readonly sharing: Sharing;
  readonly desk: TurnDesk;
  readonly engine: MirrorEngine;
  readonly writer: TurnWriter;

  private readonly questions: Questions;
  private readonly core: CoreEvents;
  private client: HubClient | null = null;
  private clientKey = "";
  private running = false;
  private joinedAt: number | null = null;
  private writeProblem: string | null = "bb is still starting";
  private hostId: string | null = null;
  private readonly environmentHosts = new Map<string, string>();
  private readonly announcing = new Map<string, NodeJS.Timeout>();
  private online = new Set<string>();
  private readonly db: SqlDatabase;
  private readonly bb: BbPluginApi;
  private readonly settings: () => RelaySettings;
  private readonly onStatus: () => void;

  constructor(options: { bb: BbPluginApi; db: SqlDatabase; settings: () => RelaySettings; onStatus: () => void }) {
    const { bb, db } = options;
    this.bb = bb;
    this.db = db;
    this.settings = options.settings;
    // While the plugin is being unloaded its bb handle is dead already.
    this.onStatus = () => {
      if (this.running) options.onStatus();
    };
    const sdk = authorSdk(bb.sdk);
    const log = (level: "info" | "warn", message: string, data?: Record<string, unknown>): void => this.log(level, message, data);
    const request = (to: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown> => this.request(to, method, params, timeoutMs);
    const isOnline = (memberId: string): boolean => this.online.has(memberId);
    const release = (): void => {
      void bb.experimental_hooks.recheck("message.dispatch").catch((error: unknown) => log("warn", "could not release waiting messages", { error: String(error) }));
    };

    this.store = new MirrorStore(db);
    this.sharing = new Sharing({
      sdk,
      defaultVisibility: () => this.settings().defaultVisibility,
      joinedAt: () => this.joinedAt,
      writeBlocked: (thread) => this.writeBlocked(thread),
      wasDeleted: (threadId) => db.prepare("SELECT 1 FROM deleted_threads WHERE thread_id = ?").get(threadId) !== undefined,
    });
    this.core = new CoreEvents({ dataDir: bb.server.experimental_dataDir, baseUrl: () => bb.server.loopbackBaseUrl });
    this.desk = new TurnDesk({
      sdk,
      db,
      core: this.core,
      shared: (threadId) => this.sharing.shared(threadId),
      request,
      isOnline,
      release,
      log,
    });
    this.writer = new TurnWriter({
      db,
      store: this.store,
      agent: createAgentThreads(bb, () => this.settings()),
      request,
      isOnline,
      name: (memberId) => this.name(memberId),
      me: () => this.client?.me?.id ?? null,
      release,
      poke: (mirrorId) => this.engine.poke(mirrorId),
      log,
    });
    const { interactions } = bb.sdk.threads;
    this.questions = new Questions({
      ask: async (threadId, title, form, signal) => {
        const result = await bb.ui.requestInput({ threadId, rendererId: QUESTION_RENDERER, title, payload: form, timeoutMs: 24 * 3600_000, presentation: ANSWERED_ROW }, { signal });
        return result.outcome === "submitted" ? result.value : null;
      },
      resolve: async (threadId, interactionId, resolution) => {
        await interactions.resolve({ threadId, interactionId, resolution: resolution as Parameters<typeof interactions.resolve>[0]["resolution"] });
      },
      giveUp: (threadId) => this.writer.agentFailed(threadId, "The agent asked something that can only be answered in a thread of its own"),
      isPending: async (threadId, interactionId) => (await interactions.list({ threadId })).some((entry) => entry.id === interactionId && entry.status === "pending"),
      log,
    });
    this.engine = new MirrorEngine({
      store: this.store,
      host: createMirrorHost(bb, this.store),
      own: this.writer,
      request,
      member: (memberId) => this.members().find((member) => member.id === memberId) ?? null,
      online: () => this.members().filter((member) => member.online && member.id !== this.client?.me?.id),
      onChange: () => this.onStatus(),
      log,
    });
  }

  private log(level: "info" | "warn", message: string, data: Record<string, unknown> = {}): void {
    this.bb.log[level](Object.keys(data).length === 0 ? message : `${message} ${JSON.stringify(data)}`);
  }

  // ---- the team ---------------------------------------------------------------------

  members(): MemberInfo[] {
    return this.client?.members ?? [];
  }

  me(): MemberInfo | null {
    return this.client?.me ?? null;
  }

  isOnline(memberId: string): boolean {
    return this.online.has(memberId);
  }

  name(memberId: string): string {
    return this.members().find((member) => member.id === memberId)?.name ?? this.store.project(memberId)?.name.replace(/ \(team\)$/u, "") ?? memberId;
  }

  status(): TeamStatus {
    const { hubUrl } = this.settings();
    return {
      state: this.client?.state ?? "off",
      detail: this.client?.detail ?? null,
      hubName: this.client?.hubName ?? null,
      hubUrl: hubUrl === "" ? null : hubUrl,
      me: this.me(),
      members: this.members(),
    };
  }

  /** Ask a member's Relay. */
  ask(to: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    return this.request(to, method, params, timeoutMs);
  }

  private request(to: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.client === null) return Promise.reject(new HubRequestError("disconnected", "Not connected to the hub"));
    return this.client.request(to, method, params, timeoutMs);
  }

  // ---- life -------------------------------------------------------------------------------

  async run(signal: AbortSignal): Promise<void> {
    this.joinedAt = (await this.bb.storage.kv.get<number>(JOINED_AT)) ?? null;
    await this.checkWriting();
    await this.engine.afterRestart();
    this.writer.afterRestart();
    this.running = true;
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      void this.desk.tick((memberId) => this.name(memberId)).catch((error: unknown) => this.log("warn", "desk upkeep failed", { error: String(error) }));
      this.writer.tick();
      if (ticks % (LIST_EVERY_MS / TICK_MS) === 0) void this.engine.syncAll(false);
    }, TICK_MS);
    const unsubscribeHosts = this.bb.sdk.subscribe({
      event: "host:changed",
      callback: (change) => {
        if (change.changes.includes("host-disconnected") && (change.id === undefined || change.id === this.hostId)) this.core.disconnected();
      },
    });
    const unsubscribe = this.bb.sdk.subscribe({
      event: "thread:changed",
      callback: (change) => {
        if (change.id !== undefined) this.threadChanged(change.id, change.changes);
      },
    });
    try {
      await this.connect();
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    } finally {
      this.running = false;
      unsubscribe();
      unsubscribeHosts();
      clearInterval(timer);
      for (const pending of this.announcing.values()) clearTimeout(pending);
      this.announcing.clear();
      await this.disconnect();
      await this.engine.settle(3_000);
    }
  }

  private async disconnect(): Promise<void> {
    const { client } = this;
    this.client = null;
    this.clientKey = "";
    this.online = new Set();
    await client?.stop();
  }

  /** Follow the settings: connect, reconnect with another token, or leave. */
  async connect(): Promise<void> {
    if (!this.running) return;
    const { hubUrl, token } = this.settings();
    const key = hubUrl === "" || token === "" ? "" : JSON.stringify([hubUrl, token]);
    if (key === this.clientKey) return;
    await this.disconnect();
    this.clientKey = key;
    if (key !== "") {
      try {
        const client: HubClient = new HubClient({
          url: hubUrl,
          token,
          clientName: "bb-plugin-multiplayer",
          onRequest: ({ from, method, params }) => this.answer(from, method, params),
          onEvent: (frame) => this.heard(frame.from, frame.event),
          onWelcome: () => void this.welcomed().catch((error: unknown) => this.log("warn", "could not finish joining", { error: String(error) })),
          onMembers: () => this.membersChanged(),
          onState: (state) => {
            if (this.client === client && state !== "connected") this.online = new Set();
            this.onStatus();
          },
          log: (level, message, data) => this.log(level, message, data),
        });
        this.client = client;
        client.start();
      } catch (error) {
        this.log("warn", "the hub address does not work", { error: String(error) });
      }
    }
    this.onStatus();
  }

  private async welcomed(): Promise<void> {
    if (this.joinedAt === null) {
      this.joinedAt = Date.now();
      await this.bb.storage.kv.set(JOINED_AT, this.joinedAt);
    }
    this.client?.publish({ type: EVENTS.threadsReset });
    this.membersChanged();
  }

  private membersChanged(): void {
    const me = this.client?.me?.id;
    const before = this.online;
    this.online = new Set(this.members().filter((member) => member.online && member.id !== me).map((member) => member.id));
    for (const memberId of this.online) {
      if (before.has(memberId)) continue;
      void this.engine.syncMember(memberId, true);
      this.writer.memberOnline(memberId);
    }
    this.onStatus();
  }

  /** Writing in shared threads needs a bb release this plugin was checked with. */
  private async checkWriting(): Promise<void> {
    try {
      const [{ currentVersion }, { primaryHostId }] = await Promise.all([this.bb.sdk.system.version(), this.bb.sdk.system.config()]);
      this.writeProblem = versionBlocked(currentVersion);
      this.hostId = primaryHostId;
    } catch (error) {
      this.writeProblem = "this bb did not say its version";
      this.log("warn", "could not read bb's version", { error: String(error) });
    }
  }

  private async writeBlocked(thread: OwnThread): Promise<string | null> {
    if (this.writeProblem !== null) return this.writeProblem;
    if (thread.environmentId === null) return null;
    let hostId = this.environmentHosts.get(thread.environmentId);
    if (hostId === undefined) {
      const environment = await this.bb.sdk.environments.get({ environmentId: thread.environmentId }).catch(() => null);
      if (environment === null || typeof environment.hostId !== "string") return null;
      hostId = environment.hostId;
      this.environmentHosts.set(thread.environmentId, hostId);
    }
    return hostId === this.hostId ? null : "it runs on another machine of its author";
  }

  // ---- teammates ask -------------------------------------------------------------------------

  private async answer(from: string, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case METHODS.listThreads:
        return { threads: await this.sharing.list() };
      case METHODS.readRecords: {
        const { threadId, afterSeq, limit } = readRecordsParamsSchema.parse(params);
        return this.sharing.read(threadId, afterSeq, limit);
      }
      case METHODS.threadStatus:
        return { statuses: await this.sharing.standings(threadStatusParamsSchema.parse(params).threadIds) };
      case METHODS.requestTurn:
        return this.desk.requestTurn(from, requestTurnParamsSchema.parse(params));
      case METHODS.cancelTurn:
        await this.desk.cancelTurn(from, turnKeyParamsSchema.parse(params).key);
        return {};
      case METHODS.appendTurn:
        return this.desk.appendTurn(from, appendTurnParamsSchema.parse(params));
      case METHODS.turnGranted: {
        const { key, turnId } = turnGrantedParamsSchema.parse(params);
        if (!this.writer.granted(key, turnId)) throw new HubRequestError("not_found", "This message was withdrawn");
        return {};
      }
      case METHODS.stopTurn:
        this.writer.stoppedByAuthor(turnKeyParamsSchema.parse(params).key);
        return {};
      default:
        throw new HubRequestError("unknown_method", `Unknown method ${method}`);
    }
  }

  private heard(from: string, event: { type: string } & Record<string, unknown>): void {
    if (event.type === EVENTS.threadsReset) {
      void this.engine.syncMember(from, true);
      return;
    }
    const parsed = threadChangedEventSchema.safeParse(event);
    if (!parsed.success) return;
    const { threadId, thread, reason } = parsed.data;
    void this.engine
      .changed(from, threadId, thread, reason)
      .catch((error: unknown) => this.log("warn", "could not follow a teammate's thread", { member: from, thread: threadId, error: String(error) }));
  }

  // ---- this bb's threads change ------------------------------------------------------------------

  private threadChanged(threadId: string, changes: readonly string[]): void {
    this.writer.agentMoved(threadId);
    if (changes.includes("interactions-changed")) {
      void this.questions.changed(threadId).catch((error: unknown) => this.log("warn", "could not check a question", { error: String(error) }));
    }
    if (changes.includes("history-rewritten") || changes.includes("history-compacted")) this.sharing.historyRewritten(threadId);
    if (!changes.includes("thread-deleted")) this.announce(threadId);
  }

  /** An agent asks something. If it answers in a teammate's thread, the user is asked there. */
  asked(threadId: string, interaction: { id: string; payload: unknown }): void {
    const mirrorId = this.writer.mirrorOfAgent(threadId);
    if (mirrorId === null) return;
    void this.questions.asked(threadId, mirrorId, interaction).catch((error: unknown) => this.log("warn", "could not pass a question on", { error: String(error) }));
  }

  threadStopped(thread: { id: string; providerId: string | null }): void {
    if (thread.providerId === MIRROR_PROVIDER_ID) {
      void this.engine
        .settled(thread.id, () => this.interruptedBy(thread.id))
        .catch((error: unknown) => this.log("warn", "could not follow a copy", { thread: thread.id, error: String(error) }));
      return;
    }
    void this.desk.threadSettled(thread.id).catch((error: unknown) => this.log("warn", "could not pass a thread on", { thread: thread.id, error: String(error) }));
  }

  private async interruptedBy(threadId: string): Promise<string | null> {
    const [last] = await this.bb.sdk.threads.events.list({ threadId, order: "desc", limit: 1, types: ["system/thread/interrupted", "turn/started"] });
    const data = last?.type === "system/thread/interrupted" ? (last.data as { reason?: unknown }) : {};
    return typeof data.reason === "string" ? data.reason : null;
  }

  threadArchived(thread: { id: string; providerId: string | null }): void {
    if (thread.providerId === MIRROR_PROVIDER_ID) this.writer.abandon(thread.id);
    else this.tell(thread.id, null, "archived");
  }

  threadUnarchived(thread: { id: string; providerId: string | null }): void {
    if (thread.providerId === MIRROR_PROVIDER_ID) this.engine.poke(thread.id);
    else this.announce(thread.id);
  }

  threadDeleted(thread: { id: string; providerId: string | null }): void {
    if (thread.providerId === MIRROR_PROVIDER_ID) {
      this.writer.abandon(thread.id);
      this.engine.deletedHere(thread.id);
      return;
    }
    this.db.prepare("INSERT OR IGNORE INTO deleted_threads (thread_id, at) VALUES (?, ?)").run(thread.id, Date.now());
    this.tell(thread.id, null, "deleted");
  }

  /** Tell teammates how the thread stands, at most a few times a second while it changes. */
  announce(threadId: string): void {
    if (this.client?.state !== "connected" || this.announcing.has(threadId)) return;
    const timer = setTimeout(() => {
      this.announcing.delete(threadId);
      void this.sharing
        .shared(threadId)
        .then((thread) => {
          if (thread !== null) this.tell(threadId, thread);
        })
        .catch((error: unknown) => {
          if (!isNotFound(error)) this.log("warn", "could not announce a thread", { thread: threadId, error: String(error) });
        });
    }, ANNOUNCE_MS);
    this.announcing.set(threadId, timer);
  }

  private tell(threadId: string, thread: SharedThread | null, reason?: GoneReason): void {
    this.client?.publish({
      type: EVENTS.threadChanged,
      threadId,
      thread: thread === null ? null : sharedThreadSchema.parse(thread),
      ...(reason === undefined ? {} : { reason }),
    });
  }

  async setVisibility(threadId: string, visibility: Visibility): Promise<void> {
    await this.sharing.setVisibility(threadId, visibility);
    if (visibility === "hidden") this.tell(threadId, null, "unshared");
    else this.announce(threadId);
  }

  /** The default changed: threads nobody set follow it. */
  sharingChanged(): void {
    this.client?.publish({ type: EVENTS.threadsReset });
  }
}
