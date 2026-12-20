// What the page, the CLI and card templates share with the server.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const props = z.record(z.string(), z.string());
/** What a card shows. Stored on the Excalidraw element as customData.card. */
export const cardSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("chat"), threadId: z.string().min(1) }),
  z.object({ kind: z.literal("url"), url: z.url({ protocol: /^https?$/ }) }),
  z.object({ kind: z.literal("html"), html: z.string().min(1).max(500_000), title: z.string().optional() }),
  z.object({
    kind: z.literal("genui"),
    language: z.enum(["ui", "app"]),
    code: z.string().min(1).max(200_000),
    threadId: z.string(),
    title: z.string().optional(),
  }),
  z.object({ kind: z.literal("custom"), type: z.string(), source: z.string().optional(), props: props.default({}) }),
]);
export type Card = z.infer<typeof cardSchema>;

export const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "lowercase letters, digits, - and _, up to 48");
export const typeSchema = z.object({
  name: nameSchema,
  title: z.string().min(1).max(80),
  html: z.string().min(1).max(200_000),
  /** Source its cards read unless a card names another. */
  source: nameSchema.nullable().default(null),
  fields: z.array(z.object({ name: z.string().regex(/^[A-Za-z_]\w{0,40}$/), label: z.string(), default: z.string().default("") })).max(20).default([]),
  width: z.number().min(120).max(4000).default(420),
  height: z.number().min(80).max(4000).default(300),
});
export type CardType = z.infer<typeof typeSchema>;

const every = z.number().min(1).max(86_400);
export const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ name: nameSchema, kind: z.literal("sql"), db: z.string().min(1), query: z.string().min(1).max(20_000), every: every.default(1) }),
  z.object({ name: nameSchema, kind: z.literal("script"), command: z.string().min(1).max(50_000), every: every.default(30) }),
  z.object({ name: nameSchema, kind: z.literal("push") }),
]);
export type Source = z.infer<typeof sourceSchema>;

const sourceResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), data: z.json() }),
  z.object({ status: z.literal("error"), error: z.string() }),
  z.object({ status: z.literal("approve"), command: z.string(), hash: z.string() }),
]);
export type SourceResult = z.infer<typeof sourceResult>;

const id = z.string().min(1).max(80);
const element = z.looseObject({ id, version: z.number(), versionNonce: z.number() });
const file = z.looseObject({ id: z.string().min(1) });
const ok = z.object({ ok: z.literal(true) });
const box = { x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional() };

/** Methods the vendored GenUI renderer calls; server.ts forwards them to the genui plugin. */
export const GENUI_METHODS = [
  "load_data", "load_image", "load_audio", "load_asset", "sketch_font",
  "web_image", "web_search", "web_photo", "web_geocode", "web_tile",
  "project_changes", "project_patches", "project_commits", "project_pull_request",
  "project_threads", "project_environments", "project_environment",
] as const;
const forwarded = Object.fromEntries(GENUI_METHODS.map((m) => [m, { input: z.json(), output: z.json() }])) as unknown as Record<
  (typeof GENUI_METHODS)[number],
  { input: z.ZodType<any>; output: z.ZodType<any> }
>;

export const contract = defineRpcContract({
  ...forwarded,
  boards_list: {
    input: z.null(),
    output: z.object({ boards: z.array(z.object({ id, name: z.string(), updatedAt: z.number() })) }),
    tags: () => ["boards"],
  },
  board_create: { input: z.object({ name: z.string().trim().min(1).max(120) }), output: z.object({ id }) },
  board_rename: { input: z.object({ id, name: z.string().trim().min(1).max(120) }), output: ok },
  board_delete: { input: z.object({ id }), output: ok },
  /** Elements and files written after `since`; 0 reads the whole board. */
  board_get: {
    input: z.object({ id, since: z.number() }),
    output: z.object({ name: z.string(), seq: z.number(), elements: z.array(element), files: z.array(file), drafts: z.boolean() }),
  },
  board_save: { input: z.object({ id, client: z.string(), elements: z.array(element), files: z.array(file) }), output: ok },
  /** Shapes an agent drew as skeletons; the first open page turns them into elements. */
  drafts_take: { input: z.object({ id }), output: z.object({ skeletons: z.array(z.json()) }) },
  card_add: { input: z.object({ board: id, card: cardSchema, ...box }), output: z.object({ id }) },
  /** Starts a thread that changes this board; `request` is what bb's composer submits, x and y the middle of the view. */
  prompt_start: { input: z.object({ board: id, request: z.record(z.string(), z.json()), x: z.number(), y: z.number() }), output: z.object({ id }) },
  prompts_list: {
    input: z.object({ board: id }),
    output: z.object({ threads: z.array(z.object({ id, archived: z.boolean(), state: z.enum(["idle", "working", "waiting", "failed"]) })) }),
    tags: ({ board }) => [`prompts:${board}`],
  },
  types_list: { input: z.null(), output: z.object({ types: z.array(typeSchema) }), tags: () => ["types"] },
  source_data: { input: z.object({ source: nameSchema, props }), output: sourceResult, tags: ({ source }) => [`source:${source}`] },
  source_approve: { input: z.object({ source: nameSchema, hash: z.string() }), output: ok },
  library_get: { input: z.null(), output: z.object({ items: z.array(z.json()) }) },
  library_set: { input: z.object({ items: z.array(z.json()) }), output: ok },
});
