// The hub: authenticates members and routes requests and events between
// their bb plugins, team by team. It keeps no thread data.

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
  HUB_JOIN_PATH,
  HUB_MAX_FRAME_BYTES,
  HUB_METHODS,
  HUB_PING_METHOD,
  HUB_PROBE_FROM,
  HUB_PROTOCOL_VERSION,
  HUB_TARGET,
  HUB_WS_PATH,
  clientFrameSchema,
  clientHelloSchema,
  encodeFrame,
  joinRequestSchema,
  parseJson,
  roleSchema,
  type HubError,
  type JoinResult,
  type MemberInfo,
  type PublicInvite,
  type Role,
  type TeamDetails,
  type TeamInfo,
} from "./protocol.ts";
import {
  HubStoreError,
  addMember,
  createInvite,
  createTeamWithAdmin,
  deleteTeam,
  emptyHubState,
  hashToken,
  leaveTeam,
  liveInvites,
  redeemInvite,
  removeMember,
  renameTeam,
  revokeInvite,
  setMemberRole,
  type HubState,
  type HubStore,
  type StoredInvite,
  type StoredMember,
  type StoredTeam,
} from "./store.ts";
import { z } from "zod";

export interface HubLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

const silentLogger: HubLogger = { info() {}, warn() {} };

export interface HubOptions {
  store: HubStore;
  /** The team `invite()` adds to when the hub has none yet. */
  name?: string;
  logger?: HubLogger;
  requestTimeoutMs?: number;
  authTimeoutMs?: number;
  heartbeatMs?: number;
  /** A member who sent nothing for this long, asked or not, is disconnected (default 3 heartbeats). */
  silentMs?: number;
  /** How often to re-read the store to pick up CLI edits (0 = never). */
  reloadIntervalMs?: number;
}

interface Connection {
  socket: WebSocket;
  teamId: string;
  member: StoredMember;
  alive: boolean;
  /** When the member last sent a frame. */
  heardAt: number;
}

function connectionKey(teamId: string, memberId: string): string {
  return `${teamId}/${memberId}`;
}

const idParams = z.object({ id: z.string().min(1).max(128) });
const roleParams = z.object({ id: z.string().min(1).max(128), role: roleSchema });
const nameParams = z.object({ name: z.string().min(1).max(120) });
const inviteParams = z
  .object({ role: roleSchema.optional(), note: z.string().max(200).optional() })
  .optional();

function publicInvite(invite: StoredInvite): PublicInvite {
  const { id, role, createdAt, expiresAt, createdBy, note } = invite;
  return { id, role, createdAt, expiresAt, createdBy, note };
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
    return this.options.name ?? "team";
  }

  get teams(): TeamInfo[] {
    return this.state.teams.map((team) => ({ id: team.id, name: team.name }));
  }

  /**
   * Re-read the store (the CLI and other processes edit it too). Members who
   * were removed, whose token changed or whose team is gone are disconnected;
   * the others hear about changes to their team.
   */
  async reload(): Promise<void> {
    const before = new Map(this.state.teams.map((team) => [team.id, this.teamKey(team)]));
    const loaded = await this.options.store.load();
    this.state = loaded ?? emptyHubState();
    for (const connection of [...this.connections.values()]) {
      const team = this.team(connection.teamId);
      const current = team?.members.find((member) => member.id === connection.member.id);
      if (team === undefined) {
        this.disconnect(connection, HUB_CLOSE_CODES.teamDeleted, "The team was deleted");
      } else if (current === undefined) {
        this.disconnect(connection, HUB_CLOSE_CODES.removed, `You were removed from ${team.name}`);
      } else if (current.tokenHash !== connection.member.tokenHash) {
        this.disconnect(connection, HUB_CLOSE_CODES.unauthorized, "This member token was replaced");
      } else {
        connection.member = current;
      }
    }
    for (const team of this.state.teams) {
      if (before.get(team.id) !== this.teamKey(team)) this.broadcastMembers(team.id);
    }
  }

  private teamKey(team: StoredTeam): string {
    return [team.name, ...team.members.map((member) => `${member.id}\u0000${member.name}\u0000${member.role}`)].join("\u0001");
  }

  private team(id: string): StoredTeam | undefined {
    return this.state.teams.find((team) => team.id === id);
  }

  private disconnect(connection: Connection, code: number, reason: string): void {
    this.logger.info("disconnecting member", { team: connection.teamId, member: connection.member.id, reason });
    connection.socket.close(code, reason.slice(0, 120));
    this.dropConnection(connection);
  }

  /** The members of a team (the hub's only team by default) and who is online. */
  members(teamId?: string): MemberInfo[] {
    const team = teamId === undefined ? this.state.teams[0] : this.team(teamId);
    if (team === undefined) return [];
    return team.members.map((member) => ({
      id: member.id,
      name: member.name,
      online: this.connections.has(connectionKey(team.id, member.id)),
      role: member.role,
    }));
  }

  /** Add a member and hand back their token (tests and scripts). */
  async invite(
    name: string,
    options: { reissue?: boolean; team?: string; role?: Role; owner?: boolean } = {},
  ): Promise<{ member: MemberInfo; token: string; reissued: boolean; team: TeamInfo }> {
    const { team, member, token, reissued } = await addMember(this.options.store, name, {
      ...options,
      teamName: this.name,
    });
    await this.reload();
    return {
      member: { id: member.id, name: member.name, role: member.role, online: this.connections.has(connectionKey(team.id, member.id)) },
      token,
      reissued,
      team: { id: team.id, name: team.name },
    };
  }

  async remove(id: string, team?: string): Promise<boolean> {
    const removed = await removeMember(this.options.store, id, team);
    if (removed) await this.reload();
    return removed;
  }

  /** Accept WebSocket upgrades from an existing HTTP server. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    if (!path.endsWith(HUB_WS_PATH) && path !== "/") return false;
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

  /** Answer plain HTTP requests: joining with an invite, and a health check. */
  handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    if (path.endsWith(HUB_JOIN_PATH)) {
      void this.join(request, response).catch((error: unknown) => {
        this.logger.warn("join failed", { error: String(error) });
        if (!response.headersSent) reply(response, 500, { ok: false, error: { code: "internal", message: "The hub failed" } });
      });
      return;
    }
    if (path === "/healthz" || path === "/" || path.endsWith("/healthz")) {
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

  private async join(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      reply(response, 405, { ok: false, error: { code: HUB_ERROR_CODES.badRequest, message: "POST {secret, name}" } });
      return;
    }
    const body = joinRequestSchema.safeParse(parseJson(await readBody(request, 16 * 1024)));
    if (!body.success) {
      reply(response, 400, { ok: false, error: { code: HUB_ERROR_CODES.badRequest, message: "Send {secret, name}" } });
      return;
    }
    try {
      const { team, member, token } = await redeemInvite(this.options.store, body.data.secret, body.data.name);
      await this.reload();
      this.logger.info("member joined", { team: team.id, member: member.id });
      const result: JoinResult = {
        token,
        team: { id: team.id, name: team.name },
        member: { id: member.id, name: member.name, role: member.role, owner: member.owner },
      };
      reply(response, 200, { ok: true, ...result });
    } catch (error) {
      if (!(error instanceof HubStoreError)) throw error;
      const status = error.code === "invite_invalid" ? 404 : error.code === "name_taken" ? 409 : 400;
      reply(response, status, { ok: false, error: { code: error.code, message: error.message } });
    }
  }

  /** Start a standalone HTTP server for the hub. Resolves to the bound port. */
  async listen(options: HubListenOptions): Promise<number> {
    if (this.httpServer !== null) throw new Error("Hub is already listening");
    const server = createServer((request, response) => this.handleHttp(request, response));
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
    let found = this.findByTokenHash(tokenHash);
    if (found === undefined) {
      // The standalone CLI may have invited this member after we loaded.
      await this.reload();
      found = this.findByTokenHash(tokenHash);
    }
    if (found === undefined) {
      this.fatal(socket, HUB_CLOSE_CODES.unauthorized, {
        code: HUB_ERROR_CODES.unauthorized,
        message: "Unknown or revoked member token",
      });
      return;
    }
    if (socket.readyState !== WebSocket.OPEN || this.closed) return;
    const { team, member } = found;
    const key = connectionKey(team.id, member.id);

    const previous = this.connections.get(key);
    if (previous !== undefined) {
      previous.socket.close(HUB_CLOSE_CODES.replaced, "replaced by a new connection");
      this.dropConnection(previous);
    }
    const connection: Connection = { socket, teamId: team.id, member, alive: true, heardAt: Date.now() };
    this.connections.set(key, connection);
    socket.on("pong", () => {
      connection.alive = true;
    });
    socket.on("message", (raw) => {
      // A member busy sending a large answer may answer pings late.
      connection.alive = true;
      connection.heardAt = Date.now();
      this.onFrame(connection, raw);
    });
    socket.on("close", () => {
      if (this.connections.get(key) === connection) {
        this.dropConnection(connection);
        this.broadcastMembers(team.id);
      }
    });
    // Every store edit goes through the store's lock and is followed by a
    // reload, so the hub never overwrites what the CLI wrote.
    this.logger.info("member connected", { team: team.id, member: member.id });
    this.send(connection, {
      t: "welcome",
      protocol: HUB_PROTOCOL_VERSION,
      hub: { name: team.name },
      team: { id: team.id, name: team.name },
      me: { id: member.id, name: member.name, online: true, role: member.role, owner: member.owner },
      members: this.members(team.id),
    });
    this.broadcastMembers(team.id, key);
  }

  private findByTokenHash(tokenHash: string): { team: StoredTeam; member: StoredMember } | undefined {
    const expected = Buffer.from(tokenHash, "hex");
    for (const team of this.state.teams) {
      const member = team.members.find((candidate) => {
        const actual = Buffer.from(candidate.tokenHash, "hex");
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      });
      if (member !== undefined) return { team, member };
    }
    return undefined;
  }

  private onFrame(connection: Connection, raw: RawData): void {
    if (this.connections.get(connectionKey(connection.teamId, connection.member.id)) !== connection) return;
    const parsed = clientFrameSchema.safeParse(parseJson(rawToString(raw)));
    if (!parsed.success) {
      this.logger.warn("dropping malformed frame", { team: connection.teamId, member: connection.member.id });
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
          if (other === connection || other.teamId !== connection.teamId) continue;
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
    if (to === HUB_TARGET) {
      void this.answerAsHub(origin, originId, method, params);
      return;
    }
    if (to === origin.member.id) {
      fail({ code: HUB_ERROR_CODES.badRequest, message: "Cannot send a request to yourself" });
      return;
    }
    if (!this.team(origin.teamId)?.members.some((member) => member.id === to)) {
      fail({ code: HUB_ERROR_CODES.unknownMember, message: `No member ${to}` });
      return;
    }
    const target = this.connections.get(connectionKey(origin.teamId, to));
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
    if (this.connections.get(connectionKey(pending.origin.teamId, pending.origin.member.id)) !== pending.origin) return;
    this.send(
      pending.origin,
      frame.ok
        ? { t: "res", id: pending.originId, ok: true, result: frame.result }
        : { t: "res", id: pending.originId, ok: false, error: frame.error },
    );
  }

  private dropConnection(connection: Connection): void {
    const key = connectionKey(connection.teamId, connection.member.id);
    if (this.connections.get(key) === connection) {
      this.connections.delete(key);
      this.logger.info("member disconnected", { team: connection.teamId, member: connection.member.id });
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

  private broadcastMembers(teamId: string, exceptKey?: string): void {
    const team = this.team(teamId);
    if (team === undefined) return;
    const members = this.members(teamId);
    for (const [key, connection] of this.connections) {
      if (connection.teamId !== teamId || key === exceptKey) continue;
      this.send(connection, { t: "members", team: { id: team.id, name: team.name }, members });
    }
  }

  // ---- team administration ---------------------------------------------------

  private async answerAsHub(origin: Connection, id: string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.hubMethod(origin, method, params);
      this.send(origin, { t: "res", id, ok: true, result });
    } catch (error) {
      const known = error instanceof HubStoreError;
      if (!known) this.logger.warn("team request failed", { method, error: String(error) });
      const code = known ? error.code : error instanceof z.ZodError ? HUB_ERROR_CODES.badRequest : "internal";
      const message = known ? error.message : error instanceof z.ZodError ? `Bad parameters for ${method}` : "The hub failed";
      this.send(origin, { t: "res", id, ok: false, error: { code, message } });
    }
    // Leaving and deleting close connections only after the answer went out.
    const after = this.afterAnswer.get(origin);
    if (after !== undefined) {
      this.afterAnswer.delete(origin);
      after();
    }
  }

  private readonly afterAnswer = new Map<Connection, () => void>();

  private async hubMethod(origin: Connection, method: string, params: unknown): Promise<unknown> {
    const store = this.options.store;
    const teamId = origin.teamId;
    const me = origin.member;
    const requireAdmin = () => {
      if (me.role !== "admin") throw new HubStoreError(HUB_ERROR_CODES.forbidden, "Only team admins can do this");
    };
    switch (method) {
      case HUB_METHODS.teamInfo: {
        const team = this.team(teamId);
        if (team === undefined) throw new HubStoreError("team_not_found", "The team is gone");
        const details: TeamDetails = {
          team: { id: team.id, name: team.name },
          me: { id: me.id, name: me.name, online: true, role: me.role, owner: me.owner },
          members: this.members(teamId),
          invites: me.role === "admin" ? liveInvites(team).map(publicInvite) : [],
        };
        return details;
      }
      case HUB_METHODS.inviteCreate: {
        requireAdmin();
        const input = inviteParams.parse(params) ?? {};
        const { invite, secret } = await createInvite(store, {
          team: teamId,
          role: input.role ?? "member",
          note: input.note ?? null,
          createdBy: me.id,
        });
        await this.reload();
        return { invite: publicInvite(invite), secret };
      }
      case HUB_METHODS.inviteRevoke: {
        requireAdmin();
        const revoked = await revokeInvite(store, teamId, idParams.parse(params).id);
        await this.reload();
        return { revoked };
      }
      case HUB_METHODS.memberRemove: {
        requireAdmin();
        const { id } = idParams.parse(params);
        if (id === me.id) throw new HubStoreError(HUB_ERROR_CODES.badRequest, "To remove yourself, leave the team");
        const removed = await removeMember(store, id, teamId);
        await this.reload();
        return { removed };
      }
      case HUB_METHODS.memberRole: {
        requireAdmin();
        const { id, role } = roleParams.parse(params);
        const member = await setMemberRole(store, teamId, id, role);
        await this.reload();
        return { member: { id: member.id, name: member.name, role: member.role } };
      }
      case HUB_METHODS.teamRename: {
        requireAdmin();
        const team = await renameTeam(store, teamId, nameParams.parse(params).name);
        await this.reload();
        return { team: { id: team.id, name: team.name } };
      }
      case HUB_METHODS.teamDelete: {
        requireAdmin();
        await deleteTeam(store, teamId);
        this.afterAnswer.set(origin, () => void this.reload());
        return { deleted: true };
      }
      case HUB_METHODS.teamLeave: {
        const { deleted } = await leaveTeam(store, teamId, me.id);
        this.afterAnswer.set(origin, () => {
          this.disconnect(origin, HUB_CLOSE_CODES.left, "You left the team");
          void this.reload();
        });
        return { deleted };
      }
      case HUB_METHODS.teamCreate: {
        if (!me.owner) throw new HubStoreError(HUB_ERROR_CODES.forbidden, "Only the hub's owners can create teams on it");
        const { team, member, token } = await createTeamWithAdmin(store, nameParams.parse(params).name, me.name);
        await this.reload();
        const result: JoinResult = {
          token,
          team: { id: team.id, name: team.name },
          member: { id: member.id, name: member.name, role: member.role, owner: member.owner },
        };
        return result;
      }
      default:
        throw new HubStoreError(HUB_ERROR_CODES.badRequest, `The hub has no method ${method}`);
    }
  }

  private sweep(): void {
    const heartbeatMs = this.options.heartbeatMs ?? 25_000;
    const silentMs = this.options.silentMs ?? 3 * heartbeatMs;
    const now = Date.now();
    for (const connection of [...this.connections.values()]) {
      const quiet = now - connection.heardAt;
      if (!connection.alive || quiet > silentMs) {
        this.logger.warn(connection.alive ? "member went silent; terminating" : "member missed heartbeat; terminating", {
          team: connection.teamId,
          member: connection.member.id,
        });
        connection.socket.terminate();
        this.dropConnection(connection);
        this.broadcastMembers(connection.teamId);
        continue;
      }
      connection.alive = false;
      try {
        connection.socket.ping();
      } catch {
        // The close handler cleans up.
      }
      // Behind a proxy the ping is answered by the proxy: ask the member's bb itself.
      // Its answer is a frame like any other, so it moves heardAt.
      if (quiet >= heartbeatMs / 2) {
        this.send(connection, { t: "req", id: `probe-${randomUUID()}`, from: HUB_PROBE_FROM, method: HUB_PING_METHOD });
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

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function rawToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}
