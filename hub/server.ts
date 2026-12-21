// The hub: authenticates members and routes requests and events between
// their bb plugins. It keeps no thread data.

import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  HUB_CLOSE_CODES,
  HUB_ERROR_CODES,
  HUB_MAX_FRAME_BYTES,
  HUB_PROTOCOL_VERSION,
  HUB_WS_PATH,
  clientFrameSchema,
  clientHelloSchema,
  encodeFrame,
  parseJson,
  type HubError,
  type MemberInfo,
} from "./protocol.ts";
import {
  emptyHubState,
  hashToken,
  inviteMember,
  removeMember,
  type HubState,
  type HubStore,
  type StoredMember,
} from "./store.ts";

export interface HubLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

const silentLogger: HubLogger = { info() {}, warn() {} };

export interface HubOptions {
  store: HubStore;
  /** Shown to members in `welcome`. Defaults to the stored name. */
  name?: string;
  logger?: HubLogger;
  requestTimeoutMs?: number;
  authTimeoutMs?: number;
  heartbeatMs?: number;
  /** How often to re-read the store to pick up CLI edits (0 = never). */
  reloadIntervalMs?: number;
}

interface Connection {
  socket: WebSocket;
  member: StoredMember;
  alive: boolean;
}

interface PendingRequest {
  originId: string;
  origin: Connection;
  target: Connection;
  timer: NodeJS.Timeout;
}

export interface HubListenOptions {
  host?: string;
  port: number;
}

export class MultiplayerHub {
  private state: HubState = emptyHubState();
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly wss: WebSocketServer;
  private readonly logger: HubLogger;
  private readonly requestTimeoutMs: number;
  private readonly authTimeoutMs: number;
  private httpServer: Server | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private reloadTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly options: HubOptions;

  private constructor(options: HubOptions) {
    this.options = options;
    this.logger = options.logger ?? silentLogger;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.authTimeoutMs = options.authTimeoutMs ?? 10_000;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: HUB_MAX_FRAME_BYTES,
    });
    this.wss.on("connection", (socket) => this.onSocket(socket));
  }

  static async create(options: HubOptions): Promise<MultiplayerHub> {
    const hub = new MultiplayerHub(options);
    await hub.reload();
    const heartbeatMs = options.heartbeatMs ?? 25_000;
    if (heartbeatMs > 0) {
      hub.heartbeat = setInterval(() => hub.sweep(), heartbeatMs);
      hub.heartbeat.unref();
    }
    const reloadMs = options.reloadIntervalMs ?? 0;
    if (reloadMs > 0) {
      hub.reloadTimer = setInterval(() => {
        void hub.reload().catch((error: unknown) =>
          hub.logger.warn("hub store reload failed", { error: String(error) }),
        );
      }, reloadMs);
      hub.reloadTimer.unref();
    }
    return hub;
  }

  get name(): string {
    return this.options.name ?? this.state.name;
  }

  /** Re-read members from the store; disconnects members that were removed. */
  async reload(): Promise<void> {
    const before = this.membershipKey();
    const loaded = await this.options.store.load();
    if (loaded === null) {
      this.state = emptyHubState(this.options.name ?? "team");
      await this.options.store.save(this.state);
    } else {
      this.state = loaded;
    }
    for (const [id, connection] of this.connections) {
      const current = this.state.members.find((member) => member.id === id);
      if (
        current === undefined ||
        current.tokenHash !== connection.member.tokenHash
      ) {
        this.logger.info("member removed or token rotated; disconnecting", {
          member: id,
        });
        connection.socket.close(HUB_CLOSE_CODES.removed, "member removed");
        this.dropConnection(connection);
      } else {
        connection.member = current;
      }
    }
    // The standalone CLI edits the store behind our back: tell members.
    if (this.membershipKey() !== before) this.broadcastMembers();
  }

  private membershipKey(): string {
    return this.state.members.map((member) => `${member.id}\u0000${member.name}`).join("\u0001");
  }

  members(): MemberInfo[] {
    return this.state.members.map((member) => ({
      id: member.id,
      name: member.name,
      online: this.connections.has(member.id),
    }));
  }

  async invite(
    name: string,
    options: { reissue?: boolean } = {},
  ): Promise<{ member: MemberInfo; token: string; reissued: boolean }> {
    const { member, token, reissued } = await inviteMember(this.options.store, name, options);
    await this.reload();
    this.broadcastMembers();
    return { member: { id: member.id, name: member.name, online: this.connections.has(member.id) }, token, reissued };
  }

  async remove(id: string): Promise<boolean> {
    const removed = await removeMember(this.options.store, id);
    if (removed) {
      await this.reload();
      this.broadcastMembers();
    }
    return removed;
  }

  /** Accept WebSocket upgrades from an existing HTTP server. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = (request.url ?? "/").split("?")[0];
    if (path !== HUB_WS_PATH && path !== "/") return false;
    socket.on("error", () => {});
    // Authenticate before the WebSocket exists, so a peer without a member
    // token never gets to send a frame (or make the hub buffer one).
    void this.authorizeUpgrade(request).then(
      (authorized) => {
        if (!authorized || this.closed) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          socket.destroy();
          return;
        }
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          this.wss.emit("connection", ws, request);
        });
      },
      () => socket.destroy(),
    );
    return true;
  }

  private async authorizeUpgrade(request: IncomingMessage): Promise<boolean> {
    const header = request.headers.authorization;
    const match = typeof header === "string" ? /^Bearer\s+(\S+)$/iu.exec(header.trim()) : null;
    if (match === null) return false;
    const tokenHash = hashToken(match[1]!);
    if (this.findByTokenHash(tokenHash) !== undefined) return true;
    await this.reload();
    return this.findByTokenHash(tokenHash) !== undefined;
  }

  /** Answer plain HTTP requests (health check). */
  handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const path = (request.url ?? "/").split("?")[0];
    if (path === "/healthz" || path === "/") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ok: true,
          service: "multiplayer-hub",
          protocol: HUB_PROTOCOL_VERSION,
        }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: "not_found" }));
  }

  /** Start a standalone HTTP server for the hub. Resolves to the bound port. */
  async listen(options: HubListenOptions): Promise<number> {
    if (this.httpServer !== null) throw new Error("Hub is already listening");
    const server = createServer((request, response) =>
      this.handleHttp(request, response),
    );
    server.on("upgrade", (request, socket, head) => {
      if (!this.handleUpgrade(request, socket, head)) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, options.host ?? "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.httpServer = server;
    const address = server.address() as AddressInfo;
    this.logger.info("hub listening", {
      host: address.address,
      port: address.port,
    });
    return address.port;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    if (this.reloadTimer !== null) clearInterval(this.reloadTimer);
    for (const connection of [...this.connections.values()]) {
      connection.socket.close(HUB_CLOSE_CODES.shuttingDown, "hub shutting down");
      this.dropConnection(connection);
    }
    for (const socket of this.wss.clients) socket.terminate();
    this.wss.close();
    const server = this.httpServer;
    this.httpServer = null;
    if (server !== null) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  // ---- connection handling -------------------------------------------------

  private onSocket(socket: WebSocket): void {
    if (this.closed) {
      socket.close(HUB_CLOSE_CODES.shuttingDown, "hub shutting down");
      return;
    }
    const authTimer = setTimeout(() => {
      this.fatal(socket, HUB_CLOSE_CODES.authTimeout, {
        code: HUB_ERROR_CODES.unauthorized,
        message: "No hello within the auth timeout",
      });
    }, this.authTimeoutMs);
    socket.once("message", (data) => {
      clearTimeout(authTimer);
      void this.authenticate(socket, data).catch((error: unknown) => {
        this.logger.warn("hub auth failed", { error: String(error) });
        this.fatal(socket, HUB_CLOSE_CODES.protocol, {
          code: HUB_ERROR_CODES.badRequest,
          message: "Authentication failed",
        });
      });
    });
    socket.once("close", () => clearTimeout(authTimer));
    socket.on("error", () => {});
  }

  private async authenticate(socket: WebSocket, data: RawData): Promise<void> {
    const hello = clientHelloSchema.safeParse(parseJson(rawToString(data)));
    if (!hello.success) {
      this.fatal(socket, HUB_CLOSE_CODES.protocol, {
        code: HUB_ERROR_CODES.badRequest,
        message: "The first frame must be a hello",
      });
      return;
    }
    if (hello.data.protocol !== HUB_PROTOCOL_VERSION) {
      this.fatal(socket, HUB_CLOSE_CODES.protocol, {
        code: "protocol_mismatch",
        message: `Hub speaks protocol ${HUB_PROTOCOL_VERSION}, client sent ${hello.data.protocol}`,
      });
      return;
    }
    const tokenHash = hashToken(hello.data.token);
    let member = this.findByTokenHash(tokenHash);
    if (member === undefined) {
      // The standalone CLI may have invited this member after we loaded.
      await this.reload();
      member = this.findByTokenHash(tokenHash);
    }
    if (member === undefined) {
      this.fatal(socket, HUB_CLOSE_CODES.unauthorized, {
        code: HUB_ERROR_CODES.unauthorized,
        message: "Unknown or revoked member token",
      });
      return;
    }
    if (socket.readyState !== WebSocket.OPEN || this.closed) return;

    const previous = this.connections.get(member.id);
    if (previous !== undefined) {
      previous.socket.close(HUB_CLOSE_CODES.replaced, "replaced by a new connection");
      this.dropConnection(previous);
    }
    const connection: Connection = { socket, member, alive: true };
    this.connections.set(member.id, connection);
    socket.on("pong", () => {
      connection.alive = true;
    });
    socket.on("message", (raw) => {
      // A member busy sending a large answer may answer pings late.
      connection.alive = true;
      this.onFrame(connection, raw);
    });
    socket.on("close", () => {
      if (this.connections.get(member.id) === connection) {
        this.dropConnection(connection);
        this.broadcastMembers();
      }
    });
    // The hub never writes the store on its own: the standalone CLI may edit
    // the same file, and a stale in-memory copy would overwrite its changes.
    this.logger.info("member connected", { member: member.id });
    this.send(connection, {
      t: "welcome",
      protocol: HUB_PROTOCOL_VERSION,
      hub: { name: this.name },
      me: { id: member.id, name: member.name, online: true },
      members: this.members(),
    });
    this.broadcastMembers(member.id);
  }

  private findByTokenHash(tokenHash: string): StoredMember | undefined {
    const expected = Buffer.from(tokenHash, "hex");
    return this.state.members.find((member) => {
      const actual = Buffer.from(member.tokenHash, "hex");
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    });
  }

  private onFrame(connection: Connection, raw: RawData): void {
    if (this.connections.get(connection.member.id) !== connection) return;
    const parsed = clientFrameSchema.safeParse(parseJson(rawToString(raw)));
    if (!parsed.success) {
      this.logger.warn("dropping malformed frame", { member: connection.member.id });
      return;
    }
    const frame = parsed.data;
    switch (frame.t) {
      case "hello":
        return;
      case "req":
        this.routeRequest(connection, frame.id, frame.to, frame.method, frame.params);
        return;
      case "res":
        this.routeResponse(connection, frame);
        return;
      case "pub":
        for (const other of this.connections.values()) {
          if (other === connection) continue;
          this.send(other, {
            t: "event",
            from: connection.member.id,
            event: frame.event,
          });
        }
        return;
    }
  }

  private routeRequest(
    origin: Connection,
    originId: string,
    to: string,
    method: string,
    params: unknown,
  ): void {
    const fail = (error: HubError) =>
      this.send(origin, { t: "res", id: originId, ok: false, error });
    if (to === origin.member.id) {
      fail({ code: HUB_ERROR_CODES.badRequest, message: "Cannot send a request to yourself" });
      return;
    }
    if (!this.state.members.some((member) => member.id === to)) {
      fail({ code: HUB_ERROR_CODES.unknownMember, message: `No member ${to}` });
      return;
    }
    const target = this.connections.get(to);
    if (target === undefined) {
      fail({ code: HUB_ERROR_CODES.offline, message: `${to} is offline` });
      return;
    }
    const hubId = randomUUID();
    const timer = setTimeout(() => {
      if (this.pending.delete(hubId)) {
        fail({
          code: HUB_ERROR_CODES.timeout,
          message: `${to} did not answer ${method} in ${this.requestTimeoutMs} ms`,
        });
      }
    }, this.requestTimeoutMs);
    timer.unref();
    this.pending.set(hubId, { originId, origin, target, timer });
    this.send(target, {
      t: "req",
      id: hubId,
      from: origin.member.id,
      method,
      params,
    });
  }

  private routeResponse(
    responder: Connection,
    frame: { id: string } & ({ ok: true; result?: unknown } | { ok: false; error: HubError }),
  ): void {
    const pending = this.pending.get(frame.id);
    if (pending === undefined || pending.target !== responder) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (this.connections.get(pending.origin.member.id) !== pending.origin) return;
    this.send(
      pending.origin,
      frame.ok
        ? { t: "res", id: pending.originId, ok: true, result: frame.result }
        : { t: "res", id: pending.originId, ok: false, error: frame.error },
    );
  }

  private dropConnection(connection: Connection): void {
    if (this.connections.get(connection.member.id) === connection) {
      this.connections.delete(connection.member.id);
      this.logger.info("member disconnected", { member: connection.member.id });
    }
    for (const [hubId, pending] of this.pending) {
      if (pending.target === connection) {
        this.pending.delete(hubId);
        clearTimeout(pending.timer);
        this.send(pending.origin, {
          t: "res",
          id: pending.originId,
          ok: false,
          error: {
            code: HUB_ERROR_CODES.disconnected,
            message: `${connection.member.id} disconnected before answering`,
          },
        });
      } else if (pending.origin === connection) {
        this.pending.delete(hubId);
        clearTimeout(pending.timer);
      }
    }
  }

  private broadcastMembers(exceptId?: string): void {
    const members = this.members();
    for (const connection of this.connections.values()) {
      if (connection.member.id === exceptId) continue;
      this.send(connection, { t: "members", members });
    }
  }

  private sweep(): void {
    for (const connection of [...this.connections.values()]) {
      if (!connection.alive) {
        this.logger.warn("member missed heartbeat; terminating", {
          member: connection.member.id,
        });
        connection.socket.terminate();
        this.dropConnection(connection);
        this.broadcastMembers();
        continue;
      }
      connection.alive = false;
      try {
        connection.socket.ping();
      } catch {
        // The close handler cleans up.
      }
    }
  }

  private send(connection: Connection, frame: unknown): void {
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    connection.socket.send(encodeFrame(frame));
  }

  private fatal(socket: WebSocket, code: number, error: HubError): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(encodeFrame({ t: "error", error }));
      socket.close(code, error.message.slice(0, 120));
    }
  }
}

function rawToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}
