// Wire protocol between the hub and the bb plugins connected to it.
//
// One WebSocket per bb instance. Every frame is one JSON object with a `t`
// (type) field. The hub authenticates the first frame (`hello`), then routes:
//   - `req` from member A addressed `to` member B is forwarded to B with
//     `from: A` and a hub-assigned id; B's `res` goes back to A with A's id.
//   - `pub` from A is broadcast to every other online member as `event`.
// The hub stores no thread data. It only knows members and their tokens.

import { z } from "zod";

export const HUB_PROTOCOL_VERSION = 1;

/** Largest frame the hub accepts or forwards (thread history pages). */
export const HUB_MAX_FRAME_BYTES = 32 * 1024 * 1024;

export const HUB_WS_PATH = "/v1/ws";

export const memberIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/u, "lowercase letters, digits and dashes");

export const memberInfoSchema = z.object({
  id: memberIdSchema,
  name: z.string().min(1).max(120),
  online: z.boolean(),
});
export type MemberInfo = z.infer<typeof memberInfoSchema>;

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
  to: memberIdSchema,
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
  hub: z.object({ name: z.string() }),
  me: memberInfoSchema,
  members: z.array(memberInfoSchema),
});
export type WelcomeFrame = z.infer<typeof welcomeFrameSchema>;

export const membersFrameSchema = z.object({
  t: z.literal("members"),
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
} as const;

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
