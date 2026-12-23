// The calls the app makes to the plugin's server half.

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { visibilitySchema } from "./wire.ts";

const roleSchema = z.enum(["admin", "member"]);

const memberSchema = z.object({ id: z.string(), name: z.string(), online: z.boolean(), role: roleSchema.optional() });

const hostedSchema = z
  .union([
    z.object({ kind: z.literal("here"), port: z.number() }),
    z.object({ kind: z.literal("machine"), hostId: z.string(), machine: z.string(), port: z.number() }),
  ])
  .nullable();

export const teamStatusSchema = z.object({
  key: z.string(),
  state: z.string(),
  detail: z.string().nullable(),
  teamId: z.string().nullable(),
  teamName: z.string(),
  hubUrl: z.string(),
  me: memberSchema.nullable(),
  role: roleSchema,
  owner: z.boolean(),
  members: z.array(memberSchema),
  isDefault: z.boolean(),
  hosted: hostedSchema,
});

export const statusSchema = z.object({
  paused: z.boolean(),
  teams: z.array(teamStatusSchema),
});

export const inviteSchema = z.object({
  id: z.string(),
  role: roleSchema,
  createdAt: z.number(),
  expiresAt: z.number(),
  createdBy: z.string().nullable(),
  note: z.string().nullable(),
  /** The code itself, when this bb made the invite. */
  code: z.string().nullable(),
});

export const teamDetailsSchema = z.object({
  team: teamStatusSchema,
  invites: z.array(inviteSchema),
});

export const threadInfoSchema = z.object({
  kind: z.enum(["own", "copy", "other"]),
  visibility: visibilitySchema,
  /** In at least one team. */
  joined: z.boolean(),
  /** A copy's author's team, or the first team that sees a thread of mine. */
  team: z.object({ key: z.string(), name: z.string() }).nullable(),
  /** A thread of mine: who sees it in each team this bb is in. */
  teams: z.array(z.object({ key: z.string(), name: z.string(), visibility: visibilitySchema })),
  writeBlocked: z.string().nullable(),
  author: z.string().nullable(),
  authorOnline: z.boolean(),
});

export const authorsSchema = z.object({
  labelled: z.boolean(),
  fallback: z.string(),
  turns: z.record(z.string(), z.string()),
  messages: z.record(z.string(), z.string()),
});

export const machineSchema = z.object({ hostId: z.string(), name: z.string(), connected: z.boolean() });

export const hostOptionsSchema = z.object({
  /** The address teammates reach a hub on this computer by; null with the reason when there is none. */
  here: z.object({ url: z.string().nullable(), reason: z.string().nullable() }),
  machines: z.array(machineSchema),
  /** The command that starts a hub on a server. */
  serverCommand: z.string(),
});

const threadInput = z.object({ threadId: z.string().min(1) });
const teamInput = z.object({ team: z.string().min(1) });
const name = z.string().trim().min(1).max(120);

export const createWhereSchema = z.union([
  z.object({ kind: z.literal("here") }),
  z.object({ kind: z.literal("machine"), hostId: z.string().min(1) }),
  /** On the hub of a team this bb is an owner in. */
  z.object({ kind: z.literal("hub"), team: z.string().min(1) }),
]);

export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: statusSchema },
  joinCode: { input: z.object({ code: z.string().trim().min(1), name }), output: teamStatusSchema },
  joinToken: { input: z.object({ hubUrl: z.string().trim().min(1), token: z.string().trim().min(1) }), output: teamStatusSchema },
  leave: { input: teamInput.extend({ force: z.boolean().optional() }), output: statusSchema },
  deleteTeam: { input: teamInput, output: statusSchema },
  team: { input: teamInput, output: teamDetailsSchema },
  invite: { input: teamInput.extend({ role: roleSchema, note: z.string().max(200).optional() }), output: inviteSchema },
  revokeInvite: { input: teamInput.extend({ id: z.string().min(1) }), output: teamDetailsSchema },
  removeMember: { input: teamInput.extend({ id: z.string().min(1) }), output: teamDetailsSchema },
  setRole: { input: teamInput.extend({ id: z.string().min(1), role: roleSchema }), output: teamDetailsSchema },
  renameTeam: { input: teamInput.extend({ name }), output: teamDetailsSchema },
  setDefaultTeam: { input: teamInput, output: statusSchema },
  pause: { input: z.object({ paused: z.boolean() }), output: statusSchema },
  hostOptions: { input: z.null(), output: hostOptionsSchema },
  createTeam: { input: z.object({ teamName: name, myName: name, where: createWhereSchema }), output: teamStatusSchema },
  thread: { input: threadInput, output: threadInfoSchema },
  setVisibility: { input: threadInput.extend({ visibility: visibilitySchema, team: z.string().min(1).optional() }), output: threadInfoSchema },
  authors: { input: threadInput, output: authorsSchema },
});

export type CreateWhere = z.infer<typeof createWhereSchema>;

/** Realtime channel: the teams, a thread's visibility or its writers changed. */
export const CHANGED_CHANNEL = "changed";
