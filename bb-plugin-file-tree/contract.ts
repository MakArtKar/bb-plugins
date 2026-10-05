// Contract between the server entry and the host entry (runs on the machine
// that owns the workspace).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const workspaceInput = {
  environmentId: z.string().min(1),
  threadId: z.string().min(1),
  path: z.string().min(1),
};

export const stepFileSchema = z.object({
  status: z.string(),
  path: z.string(),
  oldPath: z.string().nullable(),
  additions: z.number(),
  deletions: z.number(),
  binary: z.boolean(),
  /** Null when the patch was too large to send. */
  patch: z.string().nullable(),
});
export type StepFile = z.infer<typeof stepFileSchema>;

export const stepDiffSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none") }),
  z.object({
    state: z.literal("ready"),
    /** True while the step is still running: "after" is the live workspace. */
    running: z.boolean(),
    beforeAt: z.number(),
    afterAt: z.number().nullable(),
    files: z.array(stepFileSchema),
    truncated: z.boolean(),
  }),
]);
export type StepDiff = z.infer<typeof stepDiffSchema>;

export const hostContract = defineRpcContract({
  snapshot: {
    input: z.object({ ...workspaceInput, kind: z.enum(["before", "after"]) }),
    output: z.object({ taken: z.boolean() }),
  },
  diff: {
    input: z.object(workspaceInput),
    output: stepDiffSchema,
  },
  forget: {
    input: z.object({ environmentId: z.string().min(1), threadId: z.string().min(1) }),
    output: z.object({ ok: z.boolean() }),
  },
});

export const rpcContract = defineRpcContract({
  lastStepDiff: {
    input: z.object({ threadId: z.string().min(1) }),
    output: stepDiffSchema,
  },
});
