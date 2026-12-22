// A member's connection to the hub: authenticates, reconnects with backoff,
// answers forwarded requests, and sends its own requests and events.

import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  HUB_CLOSE_CODES,
  HUB_ERROR_CODES,
  HUB_JOIN_PATH,
  HUB_MAX_FRAME_BYTES,
  HUB_PING_METHOD,
  HUB_PROBE_FROM,
  HUB_PROTOCOL_VERSION,
  HUB_WS_PATH,
  encodeFrame,
  hubFrameSchema,
  hubHttpUrl,
  joinResultSchema,
  parseInviteCode,
  parseJson,
  type EventFrame,
  type ForwardedRequestFrame,
  type HubError,
  type JoinResult,
  type MemberInfo,
  type TeamInfo,
  type WelcomeFrame,
} from "./protocol.ts";

export type HubConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unauthorized"
  | "replaced"
  /** Removed from the team, left it, or the team was deleted: no retries. */
  | "removed"
  | "closed";

export class HubRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "HubRequestError";
  }
}

export type HubRequestHandler = (request: {
  from: string;
  method: string;
  params: unknown;
}) => Promise<unknown>;

export interface HubClientOptions {
  url: string;
  token: string;
  clientName?: string;
  clientVersion?: string;
  onRequest: HubRequestHandler;
  onEvent?: (frame: EventFrame) => void;
  onMembers?: (members: MemberInfo[]) => void;
  onWelcome?: (welcome: WelcomeFrame) => void;
  onState?: (state: HubConnectionState, detail: string | null) => void;
  log?: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
  /** First reconnect delay; doubles up to maxBackoffMs. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  /** Drop the socket when nothing arrives from the hub for this long. */
  idleTimeoutMs?: number;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/** Accepts http(s):// or ws(s):// hub addresses, with or without the path. */
export function normalizeHubUrl(input: string): string {
  const trimmed = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    ? trimmed
    : `ws://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`Unsupported hub URL scheme: ${url.protocol}`);
  }
  if (url.pathname === "" || url.pathname === "/") url.pathname = HUB_WS_PATH;
  return url.toString();
}

export class HubClient {
  private socket: WebSocket | null = null;
  private readonly pending = new Map<string, Pending>();
  private backoffMs: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private currentState: HubConnectionState = "idle";
  private stateDetail: string | null = null;
  private welcome: WelcomeFrame | null = null;
  private memberList: MemberInfo[] = [];
  private teamInfo: TeamInfo | null = null;
  private readonly url: string;
  private readonly options: HubClientOptions;

  constructor(options: HubClientOptions) {
    this.options = options;
    this.url = normalizeHubUrl(options.url);
    this.backoffMs = options.minBackoffMs ?? 1_000;
  }

  get state(): HubConnectionState {
    return this.currentState;
  }

  get detail(): string | null {
    return this.stateDetail;
  }

  get me(): MemberInfo | null {
    return this.welcome?.me ?? null;
  }

  get hubName(): string | null {
    return this.teamInfo?.name ?? this.welcome?.hub.name ?? null;
  }

  get team(): TeamInfo | null {
    return this.teamInfo;
  }

  /** My role, as of the last member list. */
  get role(): "admin" | "member" | null {
    const me = this.welcome?.me;
    if (me === undefined) return null;
    return this.memberList.find((member) => member.id === me.id)?.role ?? me.role ?? null;
  }

  get owner(): boolean {
    return this.welcome?.me.owner === true;
  }

  get members(): MemberInfo[] {
    return this.memberList;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.failPending(new HubRequestError(HUB_ERROR_CODES.disconnected, "Hub client stopped"));
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      await new Promise<void>((resolve) => {
        if (socket.readyState === WebSocket.CLOSED) return resolve();
        const timer = setTimeout(() => {
          socket.terminate();
          resolve();
        }, 2_000);
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.close(1000, "client stopping");
      });
    }
    this.setState("closed", null);
  }

  /** Ask another member's plugin. Rejects with HubRequestError. */
  request<T = unknown>(
    to: string,
    method: string,
    params?: unknown,
    timeoutMs = this.options.requestTimeoutMs ?? 90_000,
  ): Promise<T> {
    const socket = this.socket;
    if (socket === null || this.currentState !== "connected") {
      return Promise.reject(
        new HubRequestError(HUB_ERROR_CODES.disconnected, "Not connected to the hub"),
      );
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new HubRequestError(HUB_ERROR_CODES.timeout, `${method} to ${to} timed out`));
        }
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      socket.send(encodeFrame({ t: "req", id, to, method, params }));
    });
  }

  /** Broadcast an event to every other online member. */
  publish(event: { type: string } & Record<string, unknown>): boolean {
    if (this.socket === null || this.currentState !== "connected") return false;
    this.socket.send(encodeFrame({ t: "pub", event }));
    return true;
  }

  // ---- internals -------------------------------------------------------------

  private log(level: "info" | "warn", message: string, data?: Record<string, unknown>): void {
    this.options.log?.(level, message, data);
  }

  private setState(state: HubConnectionState, detail: string | null): void {
    if (this.currentState === state && this.stateDetail === detail) return;
    this.currentState = state;
    this.stateDetail = detail;
    this.options.onState?.(state, detail);
  }

  private connect(): void {
    if (this.stopped) return;
    this.setState(this.welcome === null ? "connecting" : "reconnecting", null);
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url, {
        maxPayload: HUB_MAX_FRAME_BYTES,
        handshakeTimeout: 15_000,
        // The hub authenticates the upgrade itself; the hello repeats it.
        headers: { authorization: `Bearer ${this.options.token}` },
      });
    } catch (error) {
      this.scheduleReconnect(String(error));
      return;
    }
    this.socket = socket;
    let fatal: HubError | null = null;
    let rejectedStatus: number | null = null;
    let lastError: string | null = null;

    // TCP does not report a peer that vanished without a FIN or RST (sleep,
    // network change). Ping the hub and drop the socket when nothing arrives
    // for idleTimeoutMs; the close handler then reconnects.
    const idleMs = this.options.idleTimeoutMs ?? 70_000;
    let idle: NodeJS.Timeout | null = null;
    const touch = () => {
      if (idle !== null) clearTimeout(idle);
      idle = setTimeout(() => {
        this.log("warn", "hub connection went silent; reconnecting", { idleMs });
        socket.terminate();
      }, idleMs);
      idle.unref();
    };
    const pinger = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, Math.max(250, Math.floor(idleMs / 3)));
    pinger.unref();
    touch();
    socket.on("ping", touch);
    socket.on("pong", touch);

    socket.on("unexpected-response", (request, response) => {
      rejectedStatus = response.statusCode ?? null;
      lastError = `the hub answered HTTP ${response.statusCode ?? "?"}`;
      request.destroy();
      socket.emit("close", 1006, Buffer.alloc(0));
    });

    socket.on("open", () => {
      socket.send(
        encodeFrame({
          t: "hello",
          token: this.options.token,
          protocol: HUB_PROTOCOL_VERSION,
          client: {
            name: this.options.clientName,
            version: this.options.clientVersion,
          },
        }),
      );
    });

    socket.on("message", (raw) => {
      touch();
      const parsed = hubFrameSchema.safeParse(parseJson(raw.toString()));
      if (!parsed.success) {
        this.log("warn", "dropping malformed hub frame");
        return;
      }
      const frame = parsed.data;
      switch (frame.t) {
        case "welcome":
          this.welcome = frame;
          this.memberList = frame.members;
          this.teamInfo = frame.team ?? null;
          this.backoffMs = this.options.minBackoffMs ?? 1_000;
          this.setState("connected", null);
          this.options.onWelcome?.(frame);
          this.options.onMembers?.(frame.members);
          return;
        case "members":
          this.memberList = frame.members;
          if (frame.team !== undefined) this.teamInfo = frame.team;
          this.options.onMembers?.(frame.members);
          return;
        case "req":
          void this.answer(socket, frame);
          return;
        case "res": {
          const pending = this.pending.get(frame.id);
          if (pending === undefined) return;
          this.pending.delete(frame.id);
          clearTimeout(pending.timer);
          if (frame.ok) pending.resolve(frame.result);
          else pending.reject(new HubRequestError(frame.error.code, frame.error.message));
          return;
        }
        case "event":
          this.options.onEvent?.(frame);
          return;
        case "error":
          fatal = frame.error;
          return;
      }
    });

    socket.on("error", (error) => {
      lastError = error.message;
      this.log("warn", "hub socket error", { error: error.message });
    });

    let closed = false;
    socket.on("close", (code, reasonBuffer) => {
      if (closed) return;
      closed = true;
      if (idle !== null) clearTimeout(idle);
      clearInterval(pinger);
      if (this.socket === socket) this.socket = null;
      this.failPending(
        new HubRequestError(HUB_ERROR_CODES.disconnected, "Hub connection closed"),
      );
      if (this.stopped) return;
      const reason = fatal?.message ?? reasonBuffer.toString();
      if (rejectedStatus === 401 || rejectedStatus === 403) {
        this.log("warn", "hub rejected this member token", { status: rejectedStatus });
        this.setState("unauthorized", "The hub rejected this member token (unknown, removed or replaced)");
        this.scheduleReconnect("Unauthorized", 60_000);
        return;
      }
      if (code === HUB_CLOSE_CODES.replaced) {
        // Another bb connected with the same member token. Coming back at once
        // would knock it off again, and the two would flap forever.
        this.log("warn", "another connection with this member token replaced this one");
        this.setState("replaced", "Another bb connected with this member token");
        this.scheduleReconnect("replaced", 5 * 60_000);
        return;
      }
      if (code === HUB_CLOSE_CODES.removed || code === HUB_CLOSE_CODES.left || code === HUB_CLOSE_CODES.teamDeleted) {
        // The token is gone for good: retrying would only knock on a closed door.
        this.log("warn", "no longer in the team", { code, reason });
        this.stopped = true;
        this.setState("removed", reason || "No longer in the team");
        return;
      }
      if (code === HUB_CLOSE_CODES.unauthorized) {
        this.log("warn", "hub rejected this member", { code, reason });
        this.setState("unauthorized", reason || "Unauthorized");
        // Keep retrying slowly: an admin may re-invite or restore the member.
        this.scheduleReconnect(reason || "Unauthorized", 60_000);
        return;
      }
      if (code === HUB_CLOSE_CODES.protocol) {
        this.setState("unauthorized", reason || "Protocol error");
        this.scheduleReconnect(reason || "Protocol error", 60_000);
        return;
      }
      this.scheduleReconnect(reason || lastError || `closed (${code})`);
    });
  }

  private scheduleReconnect(detail: string, fixedDelayMs?: number): void {
    if (this.stopped) return;
    if (this.currentState !== "unauthorized" && this.currentState !== "replaced") this.setState("reconnecting", detail);
    const base = fixedDelayMs ?? this.backoffMs;
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    if (fixedDelayMs === undefined) {
      this.backoffMs = Math.min(this.backoffMs * 2, this.options.maxBackoffMs ?? 30_000);
    }
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private async answer(socket: WebSocket, frame: ForwardedRequestFrame): Promise<void> {
    let reply: unknown;
    if (frame.from === HUB_PROBE_FROM && frame.method === HUB_PING_METHOD) {
      if (socket.readyState === WebSocket.OPEN) socket.send(encodeFrame({ t: "res", id: frame.id, ok: true, result: {} }));
      return;
    }
    try {
      const result = await this.options.onRequest({
        from: frame.from,
        method: frame.method,
        params: frame.params,
      });
      reply = { t: "res", id: frame.id, ok: true, result };
    } catch (error) {
      const code =
        error instanceof HubRequestError ? error.code : "handler_error";
      const message = error instanceof Error ? error.message : String(error);
      reply = { t: "res", id: frame.id, ok: false, error: { code, message: message.slice(0, 4000) } };
    }
    if (socket.readyState === WebSocket.OPEN) socket.send(encodeFrame(reply));
  }

  private failPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

/**
 * Join a team with an invite code: ask the hub named in the code for a member
 * token. Rejects with HubRequestError (invite_invalid, name_taken, ...).
 */
export async function joinWithInvite(
  code: string,
  name: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<JoinResult & { hubUrl: string }> {
  const invite = parseInviteCode(code);
  const hubUrl = normalizeHubUrl(invite.hubUrl);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(hubHttpUrl(hubUrl, HUB_JOIN_PATH), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: invite.secret, name }),
      signal: options.signal ?? AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new HubRequestError(
      HUB_ERROR_CODES.offline,
      `Cannot reach the hub at ${hubUrl}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const body = parseJson(await response.text()) as { ok?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
  if (!response.ok || body?.ok !== true) {
    const code = typeof body?.error?.code === "string" ? body.error.code : `http_${response.status}`;
    const message =
      typeof body?.error?.message === "string" ? body.error.message : `The hub answered HTTP ${response.status}`;
    throw new HubRequestError(code, message);
  }
  const result = joinResultSchema.safeParse(body);
  if (!result.success) throw new HubRequestError(HUB_ERROR_CODES.badRequest, "The hub sent an answer this plugin does not understand");
  return { ...result.data, hubUrl };
}
