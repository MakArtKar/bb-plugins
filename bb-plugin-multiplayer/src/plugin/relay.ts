// Ties the parts together: the teams' hub connections, what teammates may ask
// this bb, what this bb tells them, and the copies of their threads.
//
// Teammates are peers, `<team key>:<member id>` (see teams.ts). A request from
// a hub becomes a peer at the door, and only sees what is shared with that team.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HubClient, HubRequestError, type HubConnectionState } from "../../hub/client.ts";
import { HUB_TARGET, type MemberInfo, type Role } from "../../hub/protocol.ts";
import { MirrorEngine, type Peer } from "../mirror/engine.ts";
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
import { peerId, splitPeer, teammateOf, type Hosted, type TeamBook, type TeamEntry } from "./teams.ts";

export interface RelaySettings {
  defaultVisibility: Visibility;
  agentProvider: string;
  agentModel: string;
}

export interface TeamStatus {
  key: string;
  state: HubConnectionState | "paused";
  detail: string | null;
  teamId: string | null;
  teamName: string;
  hubUrl: string;
  me: MemberInfo | null;
  role: Role;
  owner: boolean;
  members: MemberInfo[];
  isDefault: boolean;
  hosted: Hosted | null;
}

export interface MultiplayerStatus {
  /** Disconnected from every team on purpose. */
  paused: boolean;
  teams: TeamStatus[];
}

/** One team's hub connection. */
interface Link {
  key: string;
  client: HubClient;
  signature: string;
  /** Hub member ids of teammates online, without this bb's own member. */
  online: Set<string>;
}

/** The question itself is a step of the turn, so the form leaves no row of its own. */
const ANSWERED_ROW = { label: { pending: "Your agent asks", completed: "You answered" }, icon: { glyph: "MessageQuestion" }, suppress: true } as const;
const PAUSED = "paused";
const TICK_MS = 5_000;
const LIST_EVERY_MS = 60_000;
const ANNOUNCE_MS = 200;

export class Relay {
  readonly store: MirrorStore;
  readonly sharing: Sharing;
  readonly desk: TurnDesk;
  readonly engine: MirrorEngine;
  readonly writer: TurnWriter;
  readonly book: TeamBook;

  private readonly questions: Questions;
  private readonly core: CoreEvents;
  private readonly links = new Map<string, Link>();
  private running = false;
  private paused = false;
  private writeProblem: string | null = "bb is still starting";
  private hostId: string | null = null;
  private readonly environmentHosts = new Map<string, string>();
  private readonly announcing = new Map<string, NodeJS.Timeout>();
  private readonly db: SqlDatabase;
  private readonly bb: BbPluginApi;
  private readonly settings: () => RelaySettings;
  private readonly onStatus: () => void;
  private readonly localUrl: (entry: TeamEntry) => string | null;

  constructor(options: {
    bb: BbPluginApi;
    db: SqlDatabase;
    book: TeamBook;
    settings: () => RelaySettings;
    onStatus: () => void;
    /** A shorter way to a hub this bb runs itself (loopback), or null. */
    localUrl?: (entry: TeamEntry) => string | null;
  }) {
    const { bb, db } = options;
    this.bb = bb;
    this.localUrl = options.localUrl ?? (() => null);
    this.db = db;
    this.book = options.book;
    this.settings = options.settings;
    // While the plugin is being unloaded its bb handle is dead already.
    this.onStatus = () => {
      if (this.running) options.onStatus();
    };
    const sdk = authorSdk(bb.sdk);
    const log = (level: "info" | "warn", message: string, data?: Record<string, unknown>): void => this.log(level, message, data);
    const request = (to: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown> => this.request(to, method, params, timeoutMs);
    const isOnline = (peer: string): boolean => this.isOnline(peer);
    const release = (): void => {
      void bb.experimental_hooks.recheck("message.dispatch").catch((error: unknown) => log("warn", "could not release waiting messages", { error: String(error) }));
    };

    this.store = new MirrorStore(db);
    this.sharing = new Sharing({
      sdk,
      defaultVisibility: () => this.settings().defaultVisibility,
      defaultTeam: () => this.book.defaultTeam(),
      teams: () => this.book.list(),
      myMemberIds: () =>
        new Set(
          this.book.list().flatMap((entry) => {
            const peer = this.myPeer(entry.key);
            return peer === null ? [] : [splitPeer(peer).member];
          }),
        ),
      name: (peer) => this.name(peer),
      writeBlocked: (thread) => this.writeBlocked(thread),
      wasDeleted: (threadId) => db.prepare("SELECT 1 FROM deleted_threads WHERE thread_id = ?").get(threadId) !== undefined,
    });
    this.core = new CoreEvents({ dataDir: bb.server.experimental_dataDir, baseUrl: () => bb.server.loopbackBaseUrl });
    this.desk = new TurnDesk({
      sdk,
      db,
      core: this.core,
      shared: (threadId, asker) => this.sharing.shared(threadId, splitPeer(asker).team),
      writerTag: (threadId, peer) => this.sharing.writerTag(threadId, peer),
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
      name: (peer) => this.name(peer),
      writerName: (memberId, sourceId, by) => this.copyWriterName(memberId, sourceId, by),
      me: (peer) => this.myPeer(splitPeer(peer).team),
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
      member: (peer) => this.peer(peer),
      online: () => this.onlinePeers(),
      onChange: () => this.onStatus(),
      log,
    });
  }

  private log(level: "info" | "warn", message: string, data: Record<string, unknown> = {}): void {
    this.bb.log[level](Object.keys(data).length === 0 ? message : `${message} ${JSON.stringify(data)}`);
  }

  // ---- teams and teammates -----------------------------------------------------------

  /** My peer id in a team. */
  myPeer(team: string): string | null {
    const id = this.links.get(team)?.client.me?.id ?? this.book.get(team)?.memberId ?? null;
    return id === null ? null : peerId(team, id);
  }

  /** My name in a team. */
  myName(team: string): string | null {
    return this.links.get(team)?.client.me?.name ?? this.book.get(team)?.memberName ?? null;
  }

  isOnline(peer: string): boolean {
    const { team, member } = splitPeer(peer);
    return this.links.get(team)?.online.has(member) ?? false;
  }

  teamName(team: string): string | null {
    return this.links.get(team)?.client.team?.name ?? this.book.get(team)?.teamName ?? null;
  }

  peer(peer: string): Peer | null {
    const { team, member } = splitPeer(peer);
    const info = this.links.get(team)?.client.members.find((candidate) => candidate.id === member);
    if (info === undefined) return null;
    return { id: peer, name: info.name, online: this.isOnline(peer), teamName: this.teamName(team) };
  }

  /** Teammates online in every team, without this bb's own members. */
  onlinePeers(): Peer[] {
    const out: Peer[] = [];
    for (const link of this.links.values()) {
      for (const member of link.client.members) {
        if (link.online.has(member.id)) out.push({ id: peerId(link.key, member.id), name: member.name, online: true, teamName: this.teamName(link.key) });
      }
    }
    return out;
  }

  name(peer: string): string {
    const { member } = splitPeer(peer);
    return this.peer(peer)?.name ?? this.store.project(peer)?.name.replace(/ \([^)]*\)$/u, "") ?? member;
  }

  /** The name of a writer in a teammate's thread: the author names them, else the author's team does. */
  copyWriterName(memberId: string, sourceId: string, by: string): string {
    return this.store.get(memberId, sourceId)?.thread.writers[by] ?? this.name(teammateOf(memberId, by));
  }

  /** Names for the writers in a thread of this bb (turn ids, markers): a copy or one of mine. */
  async namesIn(threadId: string): Promise<(by: string) => string> {
    const mirror = this.store.byThread(threadId);
    if (mirror !== null) return (by) => this.copyWriterName(mirror.memberId, mirror.sourceId, by);
    const sharing = await this.sharing.visibility(threadId).catch(() => null);
    const writers = sharing?.writers ?? {};
    const home = sharing?.home ?? null;
    return (by) => writers[by]?.name ?? (home === null ? by : this.name(peerId(home, by)));
  }

  status(): MultiplayerStatus {
    const defaultTeam = this.book.defaultTeam();
    return {
      paused: this.paused,
      teams: this.book.list().map((entry) => {
        const client = this.links.get(entry.key)?.client ?? null;
        return {
          key: entry.key,
          state: client?.state ?? (this.paused ? "paused" : "idle"),
          detail: client?.detail ?? null,
          teamId: client?.team?.id ?? entry.teamId,
          teamName: client?.team?.name ?? entry.teamName,
          hubUrl: entry.hubUrl,
          me: client?.me ?? null,
          role: client?.role ?? entry.role,
          owner: client?.owner ?? entry.owner,
          members: client?.members ?? [],
          isDefault: entry.key === defaultTeam,
          hosted: entry.hosted,
        };
      }),
    };
  }

  /** Ask a teammate's Relay; `to` is a peer id. */
  ask(to: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    return this.request(to, method, params, timeoutMs);
  }

  private request(to: string, method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const { team, member } = splitPeer(to);
    const client = this.links.get(team)?.client;
    if (client === undefined) return Promise.reject(new HubRequestError("disconnected", "Not connected to that team's hub"));
    return client.request(member, method, params, timeoutMs);
  }

  /** Ask a team's hub itself (invites, members, roles). */
  hubRequest<T = unknown>(team: string, method: string, params?: unknown): Promise<T> {
    const client = this.links.get(team)?.client;
    if (client === undefined || client.state !== "connected") {
      return Promise.reject(new HubRequestError("disconnected", `Not connected to ${this.teamName(team) ?? "that team"}'s hub`));
    }
    return client.request<T>(HUB_TARGET, method, params, 20_000);
  }

  // ---- life -------------------------------------------------------------------------------

  async run(signal: AbortSignal): Promise<void> {
    this.paused = (await this.bb.storage.kv.get<boolean>(PAUSED)) === true;
    await this.checkWriting();
    await this.engine.afterRestart();
    this.writer.afterRestart();
    this.running = true;
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      void this.desk.tick((peer) => this.name(peer)).catch((error: unknown) => this.log("warn", "desk upkeep failed", { error: String(error) }));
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
      await Promise.all([...this.links.keys()].map((key) => this.unlink(key)));
      await this.engine.settle(3_000);
    }
  }

  private async unlink(key: string): Promise<void> {
    const link = this.links.get(key);
    if (link === undefined) return;
    this.links.delete(key);
    await link.client.stop();
  }

  /** Follow the list of teams: connect to new ones, reconnect changed ones, drop the others. */
  async connect(): Promise<void> {
    if (!this.running) return;
    const wanted = this.paused ? [] : this.book.list();
    for (const [key, link] of [...this.links]) {
      const entry = wanted.find((candidate) => candidate.key === key);
      if (entry === undefined || this.signatureOf(entry) !== link.signature) await this.unlink(key);
    }
    for (const entry of wanted) {
      if (!this.links.has(entry.key)) this.link(entry);
    }
    this.onStatus();
  }

  private urlOf(entry: TeamEntry): string {
    return this.localUrl(entry) ?? entry.hubUrl;
  }

  private signatureOf(entry: TeamEntry): string {
    return JSON.stringify([this.urlOf(entry), entry.token]);
  }

  private link(entry: TeamEntry): void {
    const { key } = entry;
    let client: HubClient;
    try {
      client = new HubClient({
        url: this.urlOf(entry),
        token: entry.token,
        clientName: "bb-plugin-multiplayer",
        onRequest: ({ from, method, params }) => this.answer(key, from, method, params),
        onEvent: (frame) => this.heard(key, frame.from, frame.event),
        onWelcome: () => void this.welcomed(key).catch((error: unknown) => this.log("warn", "could not finish joining", { team: key, error: String(error) })),
        onMembers: () => this.membersChanged(key),
        onState: (state) => {
          const link = this.links.get(key);
          if (link?.client === client && state !== "connected") link.online = new Set();
          this.onStatus();
        },
        log: (level, message, data) => this.log(level, message, { team: key, ...data }),
      });
    } catch (error) {
      this.log("warn", "the hub address does not work", { team: key, error: String(error) });
      return;
    }
    this.links.set(key, { key, client, signature: this.signatureOf(entry), online: new Set() });
    client.start();
  }

  /** Stay off every team until resumed (it lasts across restarts). */
  async setPaused(paused: boolean): Promise<void> {
    this.paused = paused;
    await this.bb.storage.kv.set(PAUSED, paused);
    await this.connect();
  }

  private async welcomed(key: string): Promise<void> {
    const client = this.links.get(key)?.client;
    if (client === undefined) return;
    await this.remember(key);
    client.publish({ type: EVENTS.threadsReset });
    this.membersChanged(key);
  }

  /** Keep what the hub says about the team and me (names, role) for when it is offline. */
  private async remember(key: string): Promise<void> {
    const client = this.links.get(key)?.client;
    const entry = this.book.get(key);
    if (client === undefined || entry === null || client.me === null) return;
    const patch: Partial<TeamEntry> = {};
    if (client.team !== null && client.team.id !== entry.teamId) patch.teamId = client.team.id;
    if (client.team !== null && client.team.name !== entry.teamName) patch.teamName = client.team.name;
    if (client.me.id !== entry.memberId) patch.memberId = client.me.id;
    if (client.me.name !== entry.memberName) patch.memberName = client.me.name;
    if (client.role !== null && client.role !== entry.role) patch.role = client.role;
    if (client.owner !== entry.owner) patch.owner = client.owner;
    if (Object.keys(patch).length > 0) await this.book.update(key, patch);
  }

  private membersChanged(key: string): void {
    const link = this.links.get(key);
    if (link === undefined) return;
    const me = link.client.me?.id;
    const before = link.online;
    link.online = new Set(link.client.members.filter((member) => member.online && member.id !== me).map((member) => member.id));
    for (const memberId of link.online) {
      if (before.has(memberId)) continue;
      const peer = peerId(key, memberId);
      void this.engine.syncMember(peer, true);
      this.writer.memberOnline(peer);
    }
    void this.remember(key).catch(() => undefined);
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


  // ---- teammates ask -------------------------------------------------------------------------

  private async answer(team: string, from: string, method: string, params: unknown): Promise<unknown> {
    const peer = peerId(team, from);
    switch (method) {
      case METHODS.listThreads:
        return { threads: await this.sharing.list(team) };
      case METHODS.readRecords: {
        const { threadId, afterSeq, limit } = readRecordsParamsSchema.parse(params);
        return this.sharing.read(threadId, team, afterSeq, limit);
      }
      case METHODS.threadStatus:
        return { statuses: await this.sharing.standings(threadStatusParamsSchema.parse(params).threadIds, team) };
      case METHODS.requestTurn:
        return this.desk.requestTurn(peer, requestTurnParamsSchema.parse(params));
      case METHODS.cancelTurn:
        await this.desk.cancelTurn(peer, turnKeyParamsSchema.parse(params).key);
        return {};
      case METHODS.appendTurn:
        return this.desk.appendTurn(peer, appendTurnParamsSchema.parse(params));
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

  private heard(team: string, from: string, event: { type: string } & Record<string, unknown>): void {
    const peer = peerId(team, from);
    if (event.type === EVENTS.threadsReset) {
      void this.engine.syncMember(peer, true);
      return;
    }
    const parsed = threadChangedEventSchema.safeParse(event);
    if (!parsed.success) return;
    const { threadId, thread, reason } = parsed.data;
    void this.engine
      .changed(peer, threadId, thread, reason)
      .catch((error: unknown) => this.log("warn", "could not follow a teammate's thread", { member: peer, thread: threadId, error: String(error) }));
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
    else this.tell(null, thread.id, null, "archived");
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
    this.tell(null, thread.id, null, "deleted");
  }


  /** Tell the thread's team how it stands, at most a few times a second while it changes. */
  announce(threadId: string): void {
    if (this.announcing.has(threadId) || ![...this.links.values()].some((link) => link.client.state === "connected")) return;
    const timer = setTimeout(() => {
      this.announcing.delete(threadId);
      void this.sharing
        .sharedIn(threadId)
        .then((found) => {
          for (const { team, thread } of found) this.tell(team, threadId, thread);
        })
        .catch((error: unknown) => {
          if (!isNotFound(error)) this.log("warn", "could not announce a thread", { thread: threadId, error: String(error) });
        });
    }, ANNOUNCE_MS);
    this.announcing.set(threadId, timer);
  }

  /** Tell a team (every team for null) that a thread changed or is gone. */
  private tell(team: string | null, threadId: string, thread: SharedThread | null, reason?: GoneReason): void {
    const event = {
      type: EVENTS.threadChanged,
      threadId,
      thread: thread === null ? null : sharedThreadSchema.parse(thread),
      ...(reason === undefined ? {} : { reason }),
    };
    for (const link of this.links.values()) {
      if (team === null || link.key === team) link.client.publish(event);
    }
  }

  /**
   * Who in a team sees a thread; a team the thread leaves hears that it is
   * gone. Without a team: the teams that see it now, or the default one when
   * none does.
   */
  async setVisibility(threadId: string, visibility: Visibility, team?: string): Promise<void> {
    if (team !== undefined && this.book.get(team) === null) throw new Error("You are not in that team");
    const before = await this.sharing.sharedIn(threadId);
    let teams = team === undefined ? before.map((entry) => entry.team) : [team];
    if (teams.length === 0) {
      const home = (await this.sharing.visibility(threadId)).home;
      teams = home === null || this.book.get(home) === null ? [] : [home];
    }
    if (teams.length === 0) throw new Error("Join a team first");
    await this.sharing.setVisibility(threadId, visibility, teams);
    const after = await this.sharing.sharedIn(threadId);
    for (const gone of before) if (!after.some((entry) => entry.team === gone.team)) this.tell(gone.team, threadId, null, "unshared");
    for (const entry of after) this.tell(entry.team, threadId, entry.thread);
  }

  /** The default changed: threads nobody set follow it. */
  sharingChanged(): void {
    for (const link of this.links.values()) link.client.publish({ type: EVENTS.threadsReset });
  }

  /** New threads go to this team. Threads that followed the old default stay in it. */
  async setDefaultTeam(team: string): Promise<void> {
    const before = this.book.defaultTeam();
    if (before === team) return;
    if (this.book.get(team) === null) throw new Error("You are not in that team");
    if (before !== null) for (const threadId of await this.sharing.following()) await this.sharing.pin(threadId, before);
    await this.book.setDefault(team);
    this.onStatus();
  }

  /** Add a team and connect to it. The first team becomes the default. */
  async addTeam(entry: Omit<TeamEntry, "key">): Promise<TeamEntry> {
    const added = await this.book.add(entry);
    await this.connect();
    return added;
  }

  /** Forget a team here. Threads shared with it stay with it, so no other team gets them. */
  async forgetTeam(team: string): Promise<void> {
    if (this.book.defaultTeam() === team) for (const threadId of await this.sharing.following()) await this.sharing.pin(threadId, team);
    await this.book.remove(team);
    await this.connect();
  }

  /** Wait until a team's connection settles (connected, refused or removed). */
  async settled(team: string, timeoutMs = 8_000): Promise<TeamStatus | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = this.status().teams.find((candidate) => candidate.key === team) ?? null;
      if (status === null || ["connected", "unauthorized", "removed", "replaced"].includes(status.state) || Date.now() > deadline) return status;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
