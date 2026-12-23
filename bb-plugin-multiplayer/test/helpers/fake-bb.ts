// A small bb in memory: threads with their event history, the message queue,
// an agent whose answers the test writes, and the real plugin (server half and
// mirror agent) running in it.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import { BRIDGE_INBOUND_REQUEST_METHODS, THREAD_DELTA_NOTIFICATION_METHOD, type ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createDeltaAssembler } from "@get-bb/plugin-sdk/provider-bridge/testing";
import Database from "better-sqlite3";
import plugin from "../../server.ts";
import { createMirrorBridge } from "../../src/bridge/mirror-bridge.ts";
import { isRecord, rowTurnId, type ThreadEventRow } from "../../src/shared/records.ts";
import { MIRROR_MODEL_ID, MIRROR_PROVIDER_ID, PLUGIN_ID } from "../../src/shared/wire.ts";
import { visibleText } from "../../src/turns/transcript.ts";
import { listenOnTestPort } from "./ports.ts";

type Thread = ReturnType<typeof makeThreadResponse>;
type Row = ReturnType<typeof makeQueueEntry>;
type Json = Record<string, unknown>;
type Input = Array<Json>;
type Event = Required<Pick<ThreadEventRow, "seq" | "type">> & { scope: { kind: "thread" } | { kind: "turn"; turnId: string }; data: Json; createdAt: number };

/** What the fake agent gets. Its return value is the answer; a throw fails the turn. */
export interface AgentCall {
  threadId: string;
  text: string;
  /** The agent-only parts of the message. */
  context: string;
  signal: AbortSignal;
  /** Say a piece of the answer now. */
  say(piece: string): void;
  /** Ask the user; resolves with the interaction's resolution, or null when it was cancelled. */
  ask(payload: Json): Promise<Json | null>;
}
export type Agent = (call: AgentCall) => Promise<string> | string;

export interface Turn {
  id: string;
  asked: string;
  answered: string;
  /** Null while it runs. */
  status: string | null;
}

interface Running {
  turnId: string;
  abort: AbortController;
}

interface FakeThread {
  record: Thread;
  events: Event[];
  metadata: Json;
  queue: Row[];
  running: Running | null;
  interactions: Array<{ id: string; status: string; payload: Json; settle(resolution: Json | null): void }>;
  lock: Promise<unknown>;
}

const ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";
let counter = 0;
function newId(prefix: string): string {
  counter += 1;
  let left = counter;
  let tail = "";
  for (let i = 0; i < 10; i += 1) {
    tail = ALPHABET[left % ALPHABET.length]! + tail;
    left = Math.floor(left / ALPHABET.length);
  }
  return `${prefix}${tail}`;
}

export function text(value: string): Input {
  return [{ type: "text", text: value, mentions: [] }];
}

export async function until<T>(what: string, check: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

class NotFound extends Error {
  readonly status = 404;
}

export interface FakeBbOptions {
  /** bb's public address (BB_APP_URL). */
  appUrl?: string | null;
  /** What bb.sdk.hosts.list() returns. */
  machines?: unknown[];
  /** Answers calls to the plugin's host entry on a machine. */
  callHostRpc?: (call: { hostId: string; method: string; input: unknown }) => unknown;
}

export class FakeBb {
  readonly threads = new Map<string, FakeThread>();
  /** The user's agent. */
  agent: Agent = ({ text: asked }) => `echo: ${asked}`;
  host!: FakePluginHost;
  readonly dataDir = mkdtempSync(join(tmpdir(), "fake-bb-"));
  /** Whether the machine's daemon reports in. */
  daemonAlive = true;
  /** Requests to bb's event route to refuse, as while bb starts. */
  refuseEvents = 0;

  private server!: Server;
  private url = "";
  private database!: Database.Database;
  private session = newId("session_");
  private readonly projects = new Map<string, string>([["proj_demo", "demo"], ["proj_personal", "Personal"]]);
  private readonly listeners = new Set<{ event: string; callback(change: { id?: string; changes: string[] }): void }>();
  private bridge: ReturnType<typeof createMirrorBridge> | null = null;
  private readonly bridged = new Set<string>();
  private assembler!: ReturnType<typeof experimental_createDeltaAssembler>;
  private timers: NodeJS.Timeout[] = [];
  private service: { controller: AbortController; done: Promise<void> } | null = null;
  private rechecks = 0;
  private hubs: { controller: AbortController; done: Promise<void> } | null = null;
  private readonly settings: Record<string, string>;
  private readonly options: FakeBbOptions;

  /** Most tests share new threads: they start public unless a test says otherwise (`defaultVisibility: ""` for none). */
  constructor(settings: Record<string, string>, options: FakeBbOptions = {}) {
    const { defaultVisibility = "public", ...rest } = settings;
    this.settings = defaultVisibility === "" ? rest : { ...rest, defaultVisibility };
    this.options = options;
  }

  get token(): string {
    return this.settings.token ?? "";
  }

  async start(): Promise<this> {
    writeFileSync(join(this.dataDir, "auth.json"), JSON.stringify({ hostId: "host_main", hostKey: "key_main" }));
    this.database = new Database(join(this.dataDir, "bb.db"));
    this.database.exec("CREATE TABLE host_daemon_sessions (id TEXT PRIMARY KEY, host_id TEXT, status TEXT, updated_at INTEGER)");
    this.heartbeat();
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const answer = this.takeEvents(request.url ?? "", request.headers.authorization ?? "", Buffer.concat(chunks).toString("utf8"));
        response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
      });
    });
    const port = await listenOnTestPort(
      (candidate) =>
        new Promise((resolve, reject) => {
          this.server.once("error", reject).listen(candidate, "127.0.0.1", () => resolve(candidate));
        }),
    );
    this.url = `http://127.0.0.1:${port}`;
    this.newBridge();
    this.host = createFakePluginHost({
      pluginId: PLUGIN_ID,
      dataDir: this.dataDir,
      loopbackBaseUrl: this.url,
      settings: this.settings,
      sdk: this.sdk() as never,
      agentSkillIds: [PLUGIN_ID],
      experimental_declaredIconNames: ["users"],
      appUrl: this.options.appUrl ?? null,
      ...(this.options.callHostRpc === undefined ? {} : { experimental_callHostRpc: this.options.callHostRpc as never }),
    });
    await plugin(this.host.bb);
    this.runService();
    this.timers.push(setInterval(() => this.heartbeat(), 100), setInterval(() => this.look(), 20));
    return this;
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    for (const thread of this.threads.values()) thread.running?.abort.abort();
    await this.host.harness.lifecycle.dispose();
    await new Promise((resolve) => this.server.close(resolve));
    this.database.close();
  }

  private runService(): void {
    this.hubs = this.host.harness.behavior.runService("hubs");
    this.hubs.done.catch((error: unknown) => console.error("hubs failed", error));
    this.service = this.host.harness.behavior.runService("relay");
    this.service.done.catch((error: unknown) => console.error("relay failed", error));
  }

  private heartbeat(): void {
    if (!this.daemonAlive) return;
    this.database
      .prepare("INSERT INTO host_daemon_sessions VALUES (?, 'host_main', 'active', ?) ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at")
      .run(this.session, Date.now());
  }

  // ---- what the test does as the user ---------------------------------------------------

  thread(id: string): FakeThread {
    const thread = this.threads.get(id);
    if (thread === undefined) throw new NotFound(`Thread ${id} not found`);
    return thread;
  }

  async newThread(message: string, extra: Partial<Thread> = {}): Promise<string> {
    const thread = this.create({ title: message.slice(0, 40), providerId: "fake-agent", projectId: "proj_demo", ...extra }, {});
    await this.send(thread.record.id, text(message), null);
    return thread.record.id;
  }

  /** Type a message in a thread. */
  type(threadId: string, message: string): Promise<void> {
    return this.send(threadId, text(message), null);
  }

  async stop(threadId: string): Promise<void> {
    this.interrupt(this.thread(threadId), "manual-stop");
  }

  /** "Send now" on a waiting message. */
  sendNow(threadId: string): void {
    const thread = this.thread(threadId);
    const row = thread.queue.shift();
    if (row !== undefined) this.dispatchRow(thread, row);
  }

  cancel(threadId: string): void {
    const thread = this.thread(threadId);
    const row = thread.queue.shift();
    if (row !== undefined) this.tell("message.cancelled", { entry: row });
  }

  archive(threadId: string): void {
    const { record } = this.thread(threadId);
    record.archivedAt = Date.now();
    this.tell("thread.archived", { thread: record });
    this.changed(threadId, "archived-changed");
  }

  unarchive(threadId: string): void {
    const { record } = this.thread(threadId);
    record.archivedAt = null;
    this.tell("thread.unarchived", { thread: record });
    this.changed(threadId, "archived-changed");
  }

  delete(threadId: string): void {
    const { record } = this.thread(threadId);
    this.threads.delete(threadId);
    this.tell("thread.deleted", { thread: { ...record, deletedAt: Date.now() } });
    this.changed(threadId, "thread-deleted");
  }

  fork(threadId: string): string {
    const source = this.thread(threadId);
    const fork = this.create({ ...source.record, id: newId("thr_"), title: "fork", sourceThreadId: threadId, createdAt: Date.now() }, {});
    fork.events.push(...structuredClone(source.events));
    return fork.record.id;
  }

  /** Reload the plugin, as an update or a changed setting does. bb itself keeps running. */
  async reload(): Promise<void> {
    this.host = await this.host.harness.lifecycle.reload(plugin);
    this.rechecks = 0;
    this.runService();
  }

  /** Stop bb with everything in it and start it again. */
  async restart(): Promise<void> {
    this.service?.controller.abort();
    this.hubs?.controller.abort();
    await Promise.all([this.service?.done, this.hubs?.done]);
    this.newBridge();
    this.session = newId("session_");
    for (const thread of this.threads.values()) if (thread.record.status === "active") this.interrupt(thread, "host-daemon-restarted");
    await this.reload();
  }

  /** The user leaves, or loses, the network. */
  async offline(): Promise<void> {
    await this.host.harness.behavior.callRpc("pause", { paused: true });
  }

  async online(): Promise<void> {
    await this.host.harness.behavior.callRpc("pause", { paused: false });
  }

  /** The plugin's teams as the app sees them. */
  async teams(): Promise<Array<{ key: string; state: string; teamName: string; hubUrl: string; role: string; members: Array<{ id: string; name: string; online: boolean }> }>> {
    return ((await this.host.harness.behavior.callRpc("status")) as { teams: never[] }).teams;
  }

  /** The turns of a thread as a person sees them. */
  turns(threadId: string): Turn[] {
    const events = this.threads.get(threadId)?.events ?? [];
    const turns = new Map<string, Turn>();
    const requests = new Map<string, string>();
    for (const event of events) {
      const turn = turns.get(rowTurnId(event) ?? "");
      if (event.type === "client/turn/requested") requests.set(String(event.data.requestId), visibleText(event.data.input));
      else if (event.type === "turn/started" && event.data.parentToolCallId === undefined) {
        const id = rowTurnId(event)!;
        turns.set(id, { id, asked: "", answered: "", status: null });
      } else if (turn === undefined) continue;
      else if (event.type === "turn/input/accepted") turn.asked = [turn.asked, requests.get(String(event.data.clientRequestId)) ?? ""].filter(Boolean).join("\n");
      else if (event.type === "turn/completed") turn.status = String(event.data.status);
      else if (event.type === "item/completed" && isRecord(event.data.item) && event.data.item.type === "agentMessage") turn.answered += String(event.data.item.text);
    }
    return [...turns.values()];
  }

  /** Everything that says how the plugin sees its work. */
  dump(): string {
    const database = this.host.bb.storage.database();
    const rows = ["outgoing", "desk_turns", "mirrors"].flatMap((table) => database.prepare(`SELECT json FROM ${table}`).all().map((row) => `${table} ${(row as { json: string }).json}`));
    const threads = [...this.threads.values()].map(({ record, queue }) => `${record.id} ${record.title} ${record.status} ${JSON.stringify(this.talk(record.id))} queue ${JSON.stringify(queue.map((row) => row.waitingOn))}`);
    return [...threads, ...rows, ...this.host.harness.inspection.logEntries.map((entry) => `${entry.level} ${entry.message}`)].join("\n");
  }

  /** [asked, answered, status] of each turn: easy to compare. */
  talk(threadId: string): Array<[string, string, string | null]> {
    return this.turns(threadId).map((turn) => [turn.asked, turn.answered, turn.status]);
  }

  /** The name of the project a thread is in. */
  projectName(threadId: string): string | null {
    return this.projects.get(this.thread(threadId).record.projectId) ?? null;
  }

  /** Copies of teammates' threads, by title. */
  copy(title: string): string | null {
    for (const { record } of this.threads.values()) if (record.providerId === MIRROR_PROVIDER_ID && record.title === title) return record.id;
    return null;
  }

  // ---- bb: threads and events -----------------------------------------------------------------

  private create(fields: Partial<Thread>, metadata: Json): FakeThread {
    const now = Date.now();
    const record = makeThreadResponse({ id: newId("thr_"), status: "idle", createdAt: now, updatedAt: now, ...fields });
    const thread: FakeThread = { record, events: [], metadata, queue: [], running: null, interactions: [], lock: Promise.resolve() };
    this.threads.set(record.id, thread);
    this.tell("thread.created", { thread: record });
    return thread;
  }

  private tell(event: string, payload: unknown): void {
    void this.host.harness.behavior.emitThreadEvent(event as "thread.created", structuredClone(payload) as never);
  }

  private changed(threadId: string, ...changes: string[]): void {
    for (const listener of this.listeners) if (listener.event === "thread:changed") listener.callback({ id: threadId, changes });
  }

  append(threadId: string, type: string, scope: Event["scope"], data: Json): void {
    const thread = this.thread(threadId);
    const now = Date.now();
    thread.events.push({ seq: (thread.events.at(-1)?.seq ?? 0) + 1, type, scope, data: structuredClone(data), createdAt: now });
    thread.record.updatedAt = now;
    if (data.parentToolCallId === undefined && (type === "turn/started" || type === "turn/completed")) {
      thread.record.status = type === "turn/started" ? "active" : data.status === "failed" ? "error" : "idle";
      if (type === "turn/completed") {
        const failed = data.status === "failed";
        this.tell(failed ? "thread.failed" : "thread.idle", { thread: thread.record, ...(failed ? { error: null } : {}) });
        setTimeout(() => void this.drain(thread), 5);
      }
    }
    this.changed(threadId, "events-appended", "status-changed");
  }

  /** bb's own route for the daemon's events. */
  private takeEvents(url: string, authorization: string, body: string): { status: number; body: unknown } {
    if (url !== "/internal/session/events") return { status: 404, body: {} };
    if (this.refuseEvents > 0) {
      this.refuseEvents -= 1;
      return { status: 503, body: { message: "starting" } };
    }
    const { sessionId, eventGroups } = JSON.parse(body) as { sessionId: string; eventGroups: Array<{ threadId: string; events: Array<Json & { type: string; scope: Event["scope"] }> }> };
    if (authorization !== "Bearer key_main" || sessionId !== this.session) return { status: 401, body: { message: "unknown session" } };
    for (const { threadId, events } of eventGroups) {
      for (const { type, scope, threadId: _threadId, ...data } of events) this.append(threadId, type, scope, data);
    }
    return { status: 200, body: { rejectedEvents: [] } };
  }

  // ---- bb: messages -------------------------------------------------------------------------------

  private async send(threadId: string, input: Input, originPluginId: string | null): Promise<void> {
    const thread = this.thread(threadId);
    await this.locked(thread, async () => {
      if (thread.record.status !== "active") {
        const decision = await this.ask(thread, input, [], originPluginId);
        if (decision.action === "reject") throw new Error(decision.message);
        if (decision.action === "proceed") return this.startTurn(thread, input);
        this.enqueue(thread, input, originPluginId, { kind: "plugin", pluginId: PLUGIN_ID, reason: decision.reason });
        return;
      }
      this.enqueue(thread, input, originPluginId, { kind: "thread-busy" });
    });
  }

  private enqueue(thread: FakeThread, input: Input, originPluginId: string | null, waitingOn: unknown): void {
    const now = Date.now();
    const row = makeQueueEntry({ id: newId("queued_"), threadId: thread.record.id, content: input as never, originPluginId, waitingOn: waitingOn as never, createdAt: now, updatedAt: now });
    thread.queue.push(row);
    this.tell("message.queued", { entry: row });
  }

  private locked<T>(thread: FakeThread, task: () => Promise<T>): Promise<T> {
    const run = thread.lock.catch(() => undefined).then(task);
    thread.lock = run;
    return run;
  }

  private async ask(thread: FakeThread, input: Input, rows: Row[], originPluginId: string | null) {
    const handler = this.host.harness.inspection.registrations.hooks["message.dispatch"]!;
    return (await handler(
      makeMessageDispatchHookContext({
        thread: structuredClone(thread.record),
        input: { blocks: structuredClone(input) as never, text: visibleText(input) },
        queuedMessages: structuredClone(rows),
        originPluginId,
        attempt: "start-turn",
      }),
    )) as { action: "proceed" } | { action: "wait"; reason: string } | { action: "reject"; message: string };
  }

  /**
   * When a turn ends bb sends the first message that waited for that. Messages
   * a plugin holds are passed over; they go when the plugin asks again.
   */
  private drain(thread: FakeThread, held = false): Promise<void> {
    return this.locked(thread, async () => {
      const row = thread.queue.find((candidate) => (candidate.waitingOn?.kind === "plugin") === held);
      if (row === undefined || thread.record.status === "active" || thread.record.archivedAt !== null || !this.threads.has(thread.record.id)) return;
      const decision = await this.ask(thread, row.content as unknown as Input, [row], row.originPluginId);
      if (!thread.queue.includes(row) || decision.action === "reject") return;
      if (decision.action === "wait") {
        row.waitingOn = { kind: "plugin", pluginId: PLUGIN_ID, reason: decision.reason } as never;
        return;
      }
      thread.queue.splice(thread.queue.indexOf(row), 1);
      this.dispatchRow(thread, row);
    });
  }

  private dispatchRow(thread: FakeThread, row: Row): void {
    this.tell("message.dispatched", { entry: row });
    this.startTurn(thread, row.content as unknown as Input);
  }

  /** The plugin asked bb to ask the hook again. */
  private look(): void {
    const { recheckCount } = this.host.harness.inspection;
    if (recheckCount === this.rechecks) return;
    this.rechecks = recheckCount;
    for (const thread of this.threads.values()) if (thread.queue.length > 0) void this.drain(thread, true);
  }

  private startTurn(thread: FakeThread, input: Input): void {
    const threadId = thread.record.id;
    const requestId = newId("creq_");
    thread.record.status = "active";
    this.append(threadId, "client/turn/requested", { kind: "thread" }, {
      requestId,
      source: "tell",
      initiator: "user",
      input,
      target: { kind: "new-turn" },
      execution: { model: "fake-model" },
    });
    if (thread.record.providerId === MIRROR_PROVIDER_ID) this.startMirrorTurn(threadId, input, requestId);
    else void this.runAgent(thread, input, requestId);
  }

  // ---- agents ---------------------------------------------------------------------------------------

  private async runAgent(thread: FakeThread, input: Input, requestId: string): Promise<void> {
    const threadId = thread.record.id;
    const running: Running = { turnId: newId("turn_"), abort: new AbortController() };
    const scope = { kind: "turn", turnId: running.turnId } as const;
    thread.running = running;
    if (!thread.events.some((event) => event.type === "thread/identity")) this.append(threadId, "thread/identity", { kind: "thread" }, { providerThreadId: `session-${threadId}` });
    this.append(threadId, "turn/started", scope, {});
    this.append(threadId, "turn/input/accepted", scope, { clientRequestId: requestId });
    const itemId = newId("item_");
    const live = (): boolean => thread.running === running;
    let status = "completed";
    let error: string | undefined;
    let answer = "";
    const agentOnly = input.filter((part) => part.visibility === "agent-only").map((part) => String(part.text)).join("\n");
    this.append(threadId, "item/started", scope, { item: { type: "agentMessage", id: itemId, text: "" } });
    try {
      answer = await this.agent({
        threadId,
        text: visibleText(input),
        context: agentOnly,
        signal: running.abort.signal,
        say: (delta) => void (live() && this.append(threadId, "item/agentMessage/delta", scope, { itemId, delta })),
        ask: (payload) => this.askUser(thread, payload),
      });
    } catch (reason) {
      status = "failed";
      error = reason instanceof Error ? reason.message : String(reason);
    }
    if (!live()) return;
    thread.running = null;
    if (answer !== "") this.append(threadId, "item/completed", scope, { item: { type: "agentMessage", id: itemId, text: answer } });
    this.append(threadId, "turn/completed", scope, { status, providerCheckpointId: newId("cp_"), ...(error === undefined ? {} : { error: { message: error } }) });
  }

  private askUser(thread: FakeThread, payload: Json): Promise<Json | null> {
    return new Promise((resolve) => {
      const interaction = {
        id: newId("pint_"),
        status: "pending",
        payload,
        settle: (resolution: Json | null) => {
          interaction.status = resolution === null ? "cancelled" : "resolved";
          this.changed(thread.record.id, "interactions-changed");
          resolve(resolution);
        },
      };
      thread.interactions.push(interaction);
      this.tell("interaction.pending", { thread: thread.record, interaction: { id: interaction.id, threadId: thread.record.id, status: "pending", payload } });
      this.changed(thread.record.id, "interactions-changed");
    });
  }

  private interrupt(thread: FakeThread, reason: string): void {
    const threadId = thread.record.id;
    if (thread.record.status !== "active") return;
    for (const interaction of thread.interactions) if (interaction.status === "pending") interaction.settle(null);
    this.append(threadId, "system/thread/interrupted", { kind: "thread" }, { reason });
    if (thread.record.providerId === MIRROR_PROVIDER_ID && this.bridged.has(threadId)) {
      this.call("thread/stop", { threadId, providerThreadId: `mirror_${threadId}`, activeTurnId: this.turns(threadId).find((turn) => turn.status === null)?.id ?? null, intent: "interrupt" });
      return;
    }
    const open = this.turns(threadId).find((turn) => turn.status === null);
    thread.running?.abort.abort();
    thread.running = null;
    if (open === undefined) {
      thread.record.status = "idle";
      this.tell("thread.idle", { thread: thread.record });
    } else this.append(threadId, "turn/completed", { kind: "turn", turnId: open.id }, { status: "interrupted" });
  }

  // ---- the mirror agent ------------------------------------------------------------------------------

  private newBridge(): void {
    this.bridged.clear();
    this.assembler = experimental_createDeltaAssembler({ providerId: MIRROR_PROVIDER_ID, textDeltaFlushMs: 0, entropyPrefix: newId("e") });
    const bridge = createMirrorBridge((message) => this.fromBridge(bridge, JSON.parse(JSON.stringify(message)) as Json), { retryDelayMs: 100, log: () => undefined });
    this.bridge = bridge;
  }

  private call(method: string, params: Json): void {
    this.bridge!.handleLine(JSON.stringify({ jsonrpc: "2.0", id: newId("rpc_"), method, params }));
  }

  private fromBridge(bridge: ReturnType<typeof createMirrorBridge>, message: Json): void {
    if (bridge !== this.bridge) return;
    if (message.error !== undefined) throw new Error(`mirror agent: ${JSON.stringify(message.error)}`);
    const params = message.params as Json | undefined;
    if (message.method === THREAD_DELTA_NOTIFICATION_METHOD) {
      const { threadId, deltas } = params as { threadId: string; deltas: ThreadDelta[] };
      if (!this.threads.has(threadId)) return;
      for (const event of this.assembler.assemble({ threadId, deltas }) as unknown as Array<Json & { type: string; scope: Event["scope"] }>) {
        const { type, scope, threadId: _threadId, ...data } = event;
        this.append(threadId, type, scope, data);
      }
    } else if (message.method === BRIDGE_INBOUND_REQUEST_METHODS.toolCall) {
      const { tool, arguments: input, threadId } = params as { tool: string; arguments: unknown; threadId: string };
      const reply = (content: string, success: boolean): void =>
        bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { success, contentItems: [{ type: "inputText", text: content }] } }));
      this.host.harness.behavior.callAgentTool(tool, input, { threadId }).then(
        (content) => reply(content as string, true),
        (error: unknown) => reply(String(error), false),
      );
    }
  }

  private startMirrorTurn(threadId: string, input: Input, requestId: string): void {
    const options = { model: MIRROR_MODEL_ID, permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
    if (!this.bridged.has(threadId)) {
      this.bridged.add(threadId);
      this.call("thread/start", { threadId, cwd: this.dataDir, options, instructionMode: "append" });
    }
    this.call("turn/start", { threadId, providerThreadId: `mirror_${threadId}`, input, clientRequestId: requestId, options });
  }

  // ---- bb.sdk --------------------------------------------------------------------------------------------

  private sdk(): Json {
    const copy = <T>(value: T): T => structuredClone(value);
    return {
      system: {
        version: async () => ({ currentVersion: "0.52.0" }),
        config: async () => ({ primaryHostId: "host_main" }),
      },
      files: { mkdir: async ({ path }: { path: string }) => void mkdirSync(path, { recursive: true }) },
      hosts: { list: async () => copy(this.options.machines ?? []) },
      environments: { get: async () => ({ hostId: "host_main" }) },
      projects: {
        list: async () => [...this.projects].map(([id, name]) => ({ id, name })),
        get: async ({ projectId }: { projectId: string }) => {
          const name = this.projects.get(projectId);
          if (name === undefined) throw new NotFound("Project not found");
          return { id: projectId, name };
        },
        create: async ({ name }: { name: string }) => {
          const id = newId("proj_");
          this.projects.set(id, name);
          return { id, name };
        },
        update: async ({ projectId, name }: { projectId: string; name: string }) => void this.projects.set(projectId, name),
      },
      subscribe: (listener: { event: string; callback(change: { id?: string; changes: string[] }): void }) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      threads: {
        list: async ({ archived, limit, offset = 0 }: { archived?: boolean; limit: number; offset?: number }) =>
          [...this.threads.values()]
            .filter(({ record }) => record.visibility === "visible" && (archived === undefined || (record.archivedAt !== null) === archived))
            .slice(offset, offset + limit)
            .map(({ record }) => copy(record)),
        get: async ({ threadId }: { threadId: string }) => copy(this.thread(threadId).record),
        events: { list: async (args: EventQuery) => listEvents(this.thread(args.threadId).events, args) },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => copy(this.thread(threadId).metadata),
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: Json }) => void Object.assign(this.thread(threadId).metadata, set),
        experimental_listPluginMetadata: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds
            .map((threadId) => ({ threadId, metadata: copy(this.thread(threadId).metadata) }))
            .filter(({ metadata }) => Object.keys(metadata).length > 0),
        }),
        spawn: async (args: { projectId: string; providerId?: string; title?: string; input: Input; visibility?: "hidden"; pluginMetadata?: Json }) => {
          const thread = this.create(
            { projectId: args.projectId, providerId: args.providerId ?? "fake-agent", title: args.title ?? null, visibility: args.visibility ?? "visible" },
            args.pluginMetadata ?? {},
          );
          await this.send(thread.record.id, args.input, PLUGIN_ID);
          return copy(thread.record);
        },
        send: async ({ threadId, input }: { threadId: string; input: Input }) => this.send(threadId, input, PLUGIN_ID),
        stop: async ({ threadId }: { threadId: string }) => this.stop(threadId),
        update: async ({ threadId, title }: { threadId: string; title: string }) => void (this.thread(threadId).record.title = title),
        archive: async ({ threadId }: { threadId: string }) => this.archive(threadId),
        unarchive: async ({ threadId }: { threadId: string }) => this.unarchive(threadId),
        delete: async ({ threadId }: { threadId: string }) => this.delete(threadId),
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) => copy(this.thread(threadId).queue),
          update: async ({ threadId, queuedMessageId, input }: { threadId: string; queuedMessageId: string; input: Input }) => {
            const row = this.thread(threadId).queue.find((candidate) => candidate.id === queuedMessageId);
            if (row === undefined) throw new NotFound("No such message");
            row.content = input as never;
            row.updatedAt += 1;
          },
        },
        interactions: {
          list: async ({ threadId }: { threadId: string }) => copy(this.thread(threadId).interactions.map(({ id, status, payload }) => ({ id, status, payload }))),
          resolve: async ({ threadId, interactionId, resolution }: { threadId: string; interactionId: string; resolution: Json }) =>
            this.thread(threadId).interactions.find((entry) => entry.id === interactionId)?.settle(resolution),
          cancel: async ({ threadId, interactionId }: { threadId: string; interactionId: string }) =>
            this.thread(threadId).interactions.find((entry) => entry.id === interactionId)?.settle(null),
        },
      },
    };
  }
}

interface EventQuery {
  threadId: string;
  afterSeq?: number;
  beforeSeq?: number;
  order?: "asc" | "desc";
  limit?: number;
  types?: string[];
}

export function listEvents<T extends { seq: number; type: string }>(events: readonly T[], query: Omit<EventQuery, "threadId">): T[] {
  const { afterSeq = 0, beforeSeq = Number.POSITIVE_INFINITY, order = "asc", limit = 100, types } = query;
  const found = events.filter((event) => event.seq > afterSeq && event.seq < beforeSeq && (types === undefined || types.includes(event.type)));
  if (order === "desc") found.reverse();
  return structuredClone(found.slice(0, limit));
}
