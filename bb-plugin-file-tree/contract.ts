// Contract between the server entry and the host entry (runs on the machine
// that owns the workspace).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const workspaceInput = {
  environmentId: z.string().min(1),
  threadId: z.string().min(1),
  path: z.string().min(1),
};

/**
 * What the Review panel compares. "all" and "committed" start at the merge
 * base with the base branch; "uncommitted" starts at HEAD; "last-step" uses
 * the snapshots taken around the latest agent turn.
 */
export const changesTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("all") }),
  z.object({ type: z.literal("committed") }),
  z.object({ type: z.literal("uncommitted") }),
  z.object({ type: z.literal("last-step") }),
  z.object({ type: z.literal("commit"), sha: z.string().regex(/^[0-9a-f]{4,64}$/) }),
]);
export type ChangesTarget = z.infer<typeof changesTargetSchema>;

export const changedFileSchema = z.object({
  status: z.string(),
  path: z.string(),
  oldPath: z.string().nullable(),
  additions: z.number(),
  deletions: z.number(),
  binary: z.boolean(),
  /** Null when the patch was too large to send. */
  patch: z.string().nullable(),
  /**
   * Each side's text from its first line through the end of its last hunk,
   * so the Review panel can highlight hunks that start inside a multi-line
   * construct (a docstring, a block comment). Null when unavailable or too large.
   */
  sides: z.object({ old: z.string().nullable(), new: z.string().nullable() }).nullable(),
});
export type ChangedFile = z.infer<typeof changedFileSchema>;

export const repoSchema = z.object({
  /** "" for the workspace root, else the submodule path relative to it. */
  path: z.string(),
  name: z.string(),
  /** False for a submodule that is not checked out. */
  initialized: z.boolean(),
});
export type Repo = z.infer<typeof repoSchema>;

export const commitSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
});
export type Commit = z.infer<typeof commitSchema>;

export const diffSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none"), message: z.string() }),
  z.object({
    state: z.literal("ready"),
    files: z.array(changedFileSchema),
    truncated: z.boolean(),
    /** Last step only: true while the turn runs ("after" is the live workspace). */
    running: z.boolean(),
    beforeAt: z.number().nullable(),
    afterAt: z.number().nullable(),
  }),
]);
export type Diff = z.infer<typeof diffSchema>;

export const changesSchema = z.object({
  repos: z.array(repoSchema),
  repo: z.object({
    path: z.string(),
    isGit: z.boolean(),
    /** Branch name, or the short SHA for a detached HEAD. */
    head: z.string().nullable(),
    base: z.object({ label: z.string(), sha: z.string() }).nullable(),
    /** Commits between the merge base and HEAD, newest first. */
    commits: z.array(commitSchema),
  }),
  diff: diffSchema,
});
export type Changes = z.infer<typeof changesSchema>;

export const entrySchema = z.object({
  kind: z.enum(["directory", "file"]),
  name: z.string(),
  /** Absolute path on the workspace's host. */
  path: z.string(),
});
export type Entry = z.infer<typeof entrySchema>;

export const hostContract = defineRpcContract({
  directory: {
    /** Lists `path`, dotfiles included; `path` must be `root` or inside it. */
    input: z.object({ root: z.string().min(1), path: z.string().min(1) }),
    output: z.object({ entries: z.array(entrySchema) }),
  },
  snapshot: {
    input: z.object({ ...workspaceInput, kind: z.enum(["before", "after"]) }),
    output: z.object({ taken: z.boolean() }),
  },
  changes: {
    input: z.object({
      ...workspaceInput,
      repo: z.string(),
      target: changesTargetSchema,
      /** Base branch of the environment; null lets the host guess. */
      mergeBaseBranch: z.string().nullable(),
    }),
    output: changesSchema,
  },
  forget: {
    input: z.object({ environmentId: z.string().min(1), threadId: z.string().min(1) }),
    output: z.object({ ok: z.boolean() }),
  },
});

export const rpcContract = defineRpcContract({
  directory: {
    input: z.object({ threadId: z.string().min(1), path: z.string().min(1) }),
    output: z.object({ entries: z.array(entrySchema) }),
  },
  changes: {
    input: z.object({ threadId: z.string().min(1), repo: z.string(), target: changesTargetSchema }),
    output: changesSchema.nullable(),
  },
});
