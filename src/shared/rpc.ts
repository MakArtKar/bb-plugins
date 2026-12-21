// The calls the app makes to the plugin's server half.

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { visibilitySchema } from "./wire.ts";

const memberSchema = z.object({ id: z.string(), name: z.string(), online: z.boolean() });

export const teamStatusSchema = z.object({
  state: z.string(),
  detail: z.string().nullable(),
  hubName: z.string().nullable(),
  hubUrl: z.string().nullable(),
  me: memberSchema.nullable(),
  members: z.array(memberSchema),
});

export const threadInfoSchema = z.object({
  kind: z.enum(["own", "copy", "other"]),
  visibility: visibilitySchema,
  joined: z.boolean(),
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

const threadInput = z.object({ threadId: z.string().min(1) });

export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: teamStatusSchema },
  join: { input: z.object({ hubUrl: z.string().trim().min(1), token: z.string().trim().min(1) }), output: teamStatusSchema },
  leave: { input: z.null(), output: teamStatusSchema },
  thread: { input: threadInput, output: threadInfoSchema },
  setVisibility: { input: threadInput.extend({ visibility: visibilitySchema }), output: threadInfoSchema },
  authors: { input: threadInput, output: authorsSchema },
});

/** Realtime channel: the team, a thread's visibility or its writers changed. */
export const CHANGED_CHANNEL = "changed";
