// Wire protocol between the hub and the bb plugins connected to it.
//
// One WebSocket per bb instance. Every frame is one JSON object with a `t`
// (type) field. The hub authenticates the first frame (`hello`), then routes:
//   - `req` from member A addressed `to` member B is forwarded to B with
//     `from: A` and a hub-assigned id; B's `res` goes back to A with A's id.
//   - `pub` from A is broadcast to every other online member as `event`.
// A hub holds several teams. A member token belongs to one member of one
// team, and requests and events never cross from one team to another.
// Requests addressed `to: "@hub"` go to the hub itself (team administration).
// The hub stores no thread data. It only knows teams, members and invites.

import { z } from "zod";

export const HUB_PROTOCOL_VERSION = 1;

/** Largest frame the hub accepts or forwards (thread history pages). */
export const HUB_MAX_FRAME_BYTES = 32 * 1024 * 1024;

export const HUB_WS_PATH = "/v1/ws";

/** POST {secret, name}: join a team with an invite, get a member token. */
export const HUB_JOIN_PATH = "/v1/join";

/** The address of requests meant for the hub itself. */
export const HUB_TARGET = "@hub";
/**
 * The hub asks a quiet member this, as a request from HUB_PROBE_FROM, to learn
 * that their bb still answers: a WebSocket ping only proves that whatever holds
 * the other end of the socket is alive, which behind a proxy is the proxy.
 * Members answer it; older ones answer "unknown method", which proves it as well.
 */
export const HUB_PING_METHOD = "hub.ping";
export const HUB_PROBE_FROM = "hub";

export const memberIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/u, "lowercase letters, digits and dashes");

export const roleSchema = z.enum(["admin", "member"]);
export type Role = z.infer<typeof roleSchema>;

export const memberInfoSchema = z.object({
  id: memberIdSchema,
  name: z.string().min(1).max(120),
  online: z.boolean(),
  role: roleSchema.optional(),
});
export type MemberInfo = z.infer<typeof memberInfoSchema>;

export const teamInfoSchema = z.object({
  id: memberIdSchema,
  name: z.string().min(1).max(120),
});
export type TeamInfo = z.infer<typeof teamInfoSchema>;

/** An invite as admins see it: never the secret. */
export const publicInviteSchema = z.object({
  id: z.string(),
  role: roleSchema,
  createdAt: z.number(),
  expiresAt: z.number(),
  createdBy: z.string().nullable(),
  note: z.string().nullable(),
});
export type PublicInvite = z.infer<typeof publicInviteSchema>;

export const hubErrorSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().max(4000),
});
export type HubError = z.infer<typeof hubErrorSchema>;

/** Error codes the hub itself produces for routed requests. */
export const HUB_ERROR_CODES = {
  offline: "offline",
  unknownMember: "unknown_member",
  timeout: "timeout",
  disconnected: "disconnected",
  badRequest: "bad_request",
  unauthorized: "unauthorized",
  forbidden: "forbidden",
} as const;

const requestIdSchema = z.string().min(1).max(128);
const methodSchema = z.string().min(1).max(128);

// ---- client -> hub ---------------------------------------------------------

export const clientHelloSchema = z.object({
  t: z.literal("hello"),
  token: z.string().min(1).max(512),
  protocol: z.number().int(),
  client: z
    .object({
      name: z.string().max(120).optional(),
      version: z.string().max(64).optional(),
    })
    .optional(),
});

export const clientRequestSchema = z.object({
  t: z.literal("req"),
  id: requestIdSchema,
  to: z.union([memberIdSchema, z.literal(HUB_TARGET)]),
  method: methodSchema,
  params: z.unknown().optional(),
});

export const responseSchema = z.union([
  z.object({
    t: z.literal("res"),
    id: requestIdSchema,
    ok: z.literal(true),
    result: z.unknown().optional(),
  }),
  z.object({
    t: z.literal("res"),
    id: requestIdSchema,
    ok: z.literal(false),
    error: hubErrorSchema,
  }),
]);
export type HubResponseFrame = z.infer<typeof responseSchema>;

export const clientPublishSchema = z.object({
  t: z.literal("pub"),
  event: z.object({ type: z.string().min(1).max(128) }).passthrough(),
});

export const clientFrameSchema = z.union([
  clientHelloSchema,
  clientRequestSchema,
  responseSchema,
  clientPublishSchema,
]);
export type ClientFrame = z.infer<typeof clientFrameSchema>;

// ---- hub -> client ---------------------------------------------------------

export const welcomeFrameSchema = z.object({
  t: z.literal("welcome"),
  protocol: z.number().int(),
  /** The team's name, for clients that predate teams. */
  hub: z.object({ name: z.string() }),
  team: teamInfoSchema.optional(),
  me: memberInfoSchema.extend({ owner: z.boolean().optional() }),
  members: z.array(memberInfoSchema),
});
export type WelcomeFrame = z.infer<typeof welcomeFrameSchema>;

export const membersFrameSchema = z.object({
  t: z.literal("members"),
  team: teamInfoSchema.optional(),
  members: z.array(memberInfoSchema),
});

export const forwardedRequestSchema = z.object({
  t: z.literal("req"),
  id: requestIdSchema,
  from: memberIdSchema,
  method: methodSchema,
  params: z.unknown().optional(),
});
export type ForwardedRequestFrame = z.infer<typeof forwardedRequestSchema>;

export const eventFrameSchema = z.object({
  t: z.literal("event"),
  from: memberIdSchema,
  event: z.object({ type: z.string() }).passthrough(),
});
export type EventFrame = z.infer<typeof eventFrameSchema>;

export const fatalFrameSchema = z.object({
  t: z.literal("error"),
  error: hubErrorSchema,
});

export const hubFrameSchema = z.union([
  welcomeFrameSchema,
  membersFrameSchema,
  forwardedRequestSchema,
  responseSchema,
  eventFrameSchema,
  fatalFrameSchema,
]);
export type HubFrame = z.infer<typeof hubFrameSchema>;

/** WebSocket close codes the hub uses (4000-4999 is the application range). */
export const HUB_CLOSE_CODES = {
  unauthorized: 4001,
  replaced: 4002,
  removed: 4003,
  protocol: 4004,
  authTimeout: 4005,
  shuttingDown: 4006,
  /** This member left the team. */
  left: 4007,
  /** An admin deleted the team. */
  teamDeleted: 4008,
} as const;

// ---- team administration (requests to HUB_TARGET) ---------------------------

export const HUB_METHODS = {
  /** -> TeamDetails; invites only for admins. */
  teamInfo: "team.info",
  /** admin, {role?, note?} -> {invite, secret} */
  inviteCreate: "invite.create",
  /** admin, {id} -> {revoked} */
  inviteRevoke: "invite.revoke",
  /** admin, {id} -> {removed} */
  memberRemove: "member.remove",
  /** admin, {id, role} -> {member} */
  memberRole: "member.role",
  /** admin, {name} -> {team} */
  teamRename: "team.rename",
  /** admin -> {deleted}; everyone is disconnected */
  teamDelete: "team.delete",
  /** -> {deleted}; the connection closes with `left` */
  teamLeave: "team.leave",
  /** hub owner, {name} -> JoinResult for a new team */
  teamCreate: "team.create",
} as const;

export const teamDetailsSchema = z.object({
  team: teamInfoSchema,
  me: memberInfoSchema.extend({ owner: z.boolean() }),
  members: z.array(memberInfoSchema),
  invites: z.array(publicInviteSchema),
});
export type TeamDetails = z.infer<typeof teamDetailsSchema>;

export const joinRequestSchema = z.object({
  secret: z.string().min(8).max(200),
  name: z.string().min(1).max(120),
});

export const joinResultSchema = z.object({
  token: z.string().min(1),
  team: teamInfoSchema,
  member: memberInfoSchema.omit({ online: true }).extend({ owner: z.boolean().optional() }),
});
export type JoinResult = z.infer<typeof joinResultSchema>;

// ---- invite codes ----------------------------------------------------------

/**
 * What a person pastes to join: the hub's address, the invite secret and the
 * team's name, as `mp1.<base64url JSON>`.
 */
export interface InviteCode {
  hubUrl: string;
  secret: string;
  teamName: string | null;
}

const INVITE_PREFIX = "mp1.";

const inviteCodeSchema = z.object({
  u: z.string().min(1).max(2000),
  c: z.string().min(8).max(200),
  n: z.string().max(120).optional(),
});

export function encodeInviteCode(code: InviteCode): string {
  const body = { u: code.hubUrl, c: code.secret, ...(code.teamName === null ? {} : { n: code.teamName }) };
  return `${INVITE_PREFIX}${Buffer.from(JSON.stringify(body), "utf8").toString("base64url")}`;
}

/** Throws when the text is not an invite code. Spaces and line breaks are ignored. */
export function parseInviteCode(text: string): InviteCode {
  const compact = text.replace(/\s+/gu, "");
  if (!compact.startsWith(INVITE_PREFIX)) throw new Error("This is not a team invite code (it starts with mp1.)");
  const parsed = inviteCodeSchema.safeParse(
    parseJson(Buffer.from(compact.slice(INVITE_PREFIX.length), "base64url").toString("utf8")),
  );
  if (!parsed.success) throw new Error("This invite code is damaged. Copy it again.");
  return { hubUrl: parsed.data.u, secret: parsed.data.c, teamName: parsed.data.n ?? null };
}

/** An HTTP address next to the hub's WebSocket address: `/v1/ws` -> `path`. */
export function hubHttpUrl(hubUrl: string, path: string): string {
  const url = new URL(hubUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  const base = url.pathname.endsWith(HUB_WS_PATH) ? url.pathname.slice(0, -HUB_WS_PATH.length) : url.pathname.replace(/\/$/u, "");
  url.pathname = `${base}${path}`;
  url.search = "";
  return url.toString();
}

export function encodeFrame(frame: unknown): string {
  return JSON.stringify(frame);
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
