// bb-plugin-clean-answers — rewrites the agent's answers in plainer language.
//
// The frontend asks for the assistant messages it shows; this server finds
// their Markdown in the thread timeline, runs `claude -p` (Sonnet by default),
// streams the rewrite to the frontend over realtime, and keeps it in SQLite.
// The original messages are never changed: unchecking "clean answers" in the
// thread header shows them again.
import { createHash } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { resolveClaude, runClaude } from "./lib/claude";
import { buildPrompt, DEFAULT_SKILL_PATH, expandHome, loadRules } from "./lib/prompt";
import { UPDATES_CHANNEL, type RewriteItem, type UpdatePayload } from "./lib/rows";

const threadId = z.string().min(1).max(200);
const rowId = z.string().min(1).max(500);
const itemSchema = z.object({
  rowId: z.string(),
  status: z.enum(["waiting", "queued", "running", "done", "skipped", "error"]),
  text: z.string().nullable(),
  error: z.string().nullable(),
});

export const rpcContract = defineRpcContract({
  state: {
    input: z.object({ threadId }),
    output: z.object({
      enabled: z.boolean(),
      /** The skill file with the rewrite rules, for a link in the UI. */
      skill: z.object({ hostId: z.string(), path: z.string() }).nullable(),
    }),
  },
  set_enabled: {
    input: z.object({ threadId, enabled: z.boolean() }),
    output: z.object({ enabled: z.boolean() }),
  },
  rewrites: {
    input: z.object({ threadId, rowIds: z.array(rowId).max(200) }),
    output: z.object({ items: z.array(itemSchema) }),
  },
  retry: {
    input: z.object({ threadId, rowId }),
    output: itemSchema,
  },
  /**
   * The message changed on screen (bb-plugin-modify-inplace edited it in
   * place): drop its rewrite and rewrite the text the user sees now.
   */
  source_changed: {
    input: z.object({ threadId, rowId }),
    output: z.object({ ok: z.boolean() }),
  },
  /** Every finished, still valid rewrite of the thread, on screen or not. Starts nothing. */
  prefetch: {
    input: z.object({ threadId }),
    output: z.object({ items: z.array(itemSchema) }),
  },
});

/** Edits messages in place; its edited text is what the user reads, so it is what gets rewritten. */
const MODIFY_INPLACE = "modify-inplace";
const editedTextsSchema = z.object({ items: z.array(z.object({ rowId: z.string(), text: z.string() })) });

/** Timeline pages to read back when looking for a message. */
const MAX_PAGES = 40;
/** Minimum delay between two streamed updates of one rewrite. */
const PUBLISH_INTERVAL_MS = 250;

interface SourceRow {
  /** Position in the thread; newer messages are rewritten first. */
  seq: number;
  text: string;
  turnId: string | null;
  /** The user message before this answer. */
  question: string | null;
}

interface Job {
  key: string;
  threadId: string;
  rowId: string;
  hash: string;
  source: SourceRow;
  /** The rules the job was queued with. */
  system: string;
  status: "queued" | "running";
  text: string;
  controller: AbortController;
  lastPublish: number;
  publishTimer: ReturnType<typeof setTimeout> | null;
}

interface TimelineRow {
  id: string;
  kind: string;
  role: string | null;
  seq: number;
  text: string;
  turnId: string | null;
}

/** Flattens timeline rows, including rows nested in work summaries. */
function collectRows(value: unknown, out: TimelineRow[]) {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.id === "string" && typeof row.kind === "string") {
      out.push({
        id: row.id,
        kind: row.kind,
        role: typeof row.role === "string" ? row.role : null,
        seq: typeof row.messageSeq === "number" ? row.messageSeq : 0,
        text: typeof row.text === "string" ? row.text : "",
        turnId: typeof row.turnId === "string" ? row.turnId : null,
      });
    }
    for (const nested of Object.values(row)) {
      if (Array.isArray(nested)) collectRows(nested, out);
    }
  }
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    model: {
      type: "string",
      label: "Model",
      default: "claude-sonnet-5-5",
      experimental_schema: z.string().trim().min(1).max(100),
    },
    claudePath: {
      type: "string",
      label: "Path to the claude CLI (empty: find it on the server)",
      default: "",
    },
    minChars: {
      type: "number",
      label: "Skip answers shorter than this many characters",
      default: 200,
      experimental_schema: z.number().int().min(0).max(100_000),
    },
    concurrency: {
      type: "number",
      label: "Rewrites at the same time",
      default: 2,
      experimental_schema: z.number().int().min(1).max(8),
    },
    skillPath: {
      type: "string",
      label: "Skill file with the rewrite rules (its body is the system prompt)",
      default: DEFAULT_SKILL_PATH,
      experimental_schema: z.string().trim().min(1).max(1_000),
    },
    instructions: {
      type: "string",
      label: "Extra instructions for the rewriter",
      experimental_multiline: true,
      default: "",
      experimental_schema: z.string().max(4_000),
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS enabled_threads (thread_id TEXT PRIMARY KEY, enabled_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS rewrites (
      thread_id TEXT NOT NULL,
      row_id TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, row_id)
    )`,
  ]);
  const isEnabledStmt = db.prepare(`SELECT 1 FROM enabled_threads WHERE thread_id = ?`);
  const enableStmt = db.prepare(
    `INSERT OR REPLACE INTO enabled_threads (thread_id, enabled_at) VALUES (?, ?)`,
  );
  const disableStmt = db.prepare(`DELETE FROM enabled_threads WHERE thread_id = ?`);
  const getRewriteStmt = db.prepare(
    `SELECT source_hash AS hash, text FROM rewrites WHERE thread_id = ? AND row_id = ?`,
  );
  const putRewriteStmt = db.prepare(
    `INSERT OR REPLACE INTO rewrites (thread_id, row_id, source_hash, text, created_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const deleteRewriteStmt = db.prepare(`DELETE FROM rewrites WHERE thread_id = ? AND row_id = ?`);
  const deleteThreadRewritesStmt = db.prepare(`DELETE FROM rewrites WHERE thread_id = ?`);
  const threadRewritesStmt = db.prepare(
    `SELECT row_id AS rowId, source_hash AS hash, text FROM rewrites WHERE thread_id = ?`,
  );

  const isEnabled = (thread: string) => isEnabledStmt.get(thread) !== undefined;

  const jobs = new Map<string, Job>();
  /** Queued jobs; the newest message is taken first, since the user reads from the bottom. */
  const pending: Job[] = [];
  /** Messages of a running turn, by thread; rewritten once the thread is idle. */
  const waiting = new Map<string, Set<string>>();
  /** The last failure per message, kept until a retry or a changed message. */
  const failures = new Map<string, { hash: string; error: string }>();
  let running = 0;

  const keyOf = (thread: string, row: string) => `${thread}\n${row}`;

  function hashOf(source: SourceRow, rules: string, model: string, instructions: string): string {
    return createHash("sha256")
      .update(JSON.stringify([rules, model, instructions, source.question, source.text]))
      .digest("hex");
  }

  /** The bb server's own machine, where the skill file lives. */
  let serverHostId: Promise<string | null> | null = null;
  function hostId(): Promise<string | null> {
    serverHostId ??= bb.sdk.system.config().then(
      (config) => config.primaryHostId ?? null,
      () => {
        serverHostId = null;
        return null;
      },
    );
    return serverHostId;
  }

  function publish(payload: UpdatePayload) {
    bb.realtime.publish(UPDATES_CHANNEL, payload);
  }

  function publishItem(thread: string, item: RewriteItem) {
    publish({ threadId: thread, kind: "item", item });
  }

  function jobItem(job: Job): RewriteItem {
    return { rowId: job.rowId, status: job.status, text: job.text || null, error: null };
  }

  /** Publishes streamed text at most every PUBLISH_INTERVAL_MS. */
  function publishProgress(job: Job) {
    if (job.publishTimer) return;
    const delay = Math.max(0, job.lastPublish + PUBLISH_INTERVAL_MS - Date.now());
    job.publishTimer = setTimeout(() => {
      job.publishTimer = null;
      if (jobs.get(job.key) !== job) return;
      job.lastPublish = Date.now();
      publishItem(job.threadId, jobItem(job));
    }, delay);
  }

  function finish(job: Job) {
    if (job.publishTimer) clearTimeout(job.publishTimer);
    job.publishTimer = null;
    if (jobs.get(job.key) === job) jobs.delete(job.key);
  }

  async function runJob(job: Job) {
    job.status = "running";
    publishItem(job.threadId, jobItem(job));
    const { model, claudePath, instructions } = await settings.get();
    try {
      const bin = resolveClaude(claudePath);
      if (!bin) throw new Error("claude CLI not found on the bb server; set claudePath in the plugin settings");
      const text = (
        await runClaude({
          bin,
          model,
          system: job.system,
          prompt: buildPrompt(job.source.text, job.source.question, instructions),
          signal: job.controller.signal,
          onText: (partial) => {
            job.text = partial;
            publishProgress(job);
          },
        })
      ).trim();
      // Replaced while the answer was finishing (the message was edited).
      if (jobs.get(job.key) !== job) return;
      if (!text) throw new Error("the model returned an empty answer");
      putRewriteStmt.run(job.threadId, job.rowId, job.hash, text, Date.now());
      finish(job);
      publishItem(job.threadId, { rowId: job.rowId, status: "done", text, error: null });
    } catch (cause) {
      finish(job);
      if (job.controller.signal.aborted) return;
      const error = cause instanceof Error ? cause.message : String(cause);
      bb.log.warn(`rewrite failed for ${job.rowId} in ${job.threadId}: ${error}`);
      failures.set(job.key, { hash: job.hash, error });
      publishItem(job.threadId, { rowId: job.rowId, status: "error", text: null, error });
    }
  }

  async function pump() {
    const { concurrency } = await settings.get();
    while (running < concurrency && pending.length > 0) {
      let next = 0;
      for (let index = 1; index < pending.length; index += 1) {
        if (pending[index].source.seq > pending[next].source.seq) next = index;
      }
      const [job] = pending.splice(next, 1);
      running += 1;
      void runJob(job).finally(() => {
        running -= 1;
        void pump();
      });
    }
  }

  function enqueue(thread: string, row: string, hash: string, source: SourceRow, system: string): RewriteItem {
    const job: Job = {
      key: keyOf(thread, row),
      threadId: thread,
      rowId: row,
      hash,
      source,
      system,
      status: "queued",
      text: "",
      controller: new AbortController(),
      lastPublish: 0,
      publishTimer: null,
    };
    jobs.set(job.key, job);
    pending.push(job);
    return jobItem(job);
  }

  function cancelThread(thread: string) {
    waiting.delete(thread);
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      if (pending[index].threadId === thread) pending.splice(index, 1);
    }
    for (const job of jobs.values()) {
      if (job.threadId !== thread) continue;
      job.controller.abort();
      finish(job);
    }
  }

  /** Messages edited in place by modify-inplace, with the text shown now. Empty when that plugin is off. */
  async function editedTexts(thread: string, rowIds: string[]): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    for (let start = 0; start < rowIds.length; start += 200) {
      try {
        const { items } = await bb.sdk.plugins.callRpc({
          pluginId: MODIFY_INPLACE,
          method: "edited_texts",
          input: { threadId: thread, rowIds: rowIds.slice(start, start + 200) },
          outputSchema: editedTextsSchema,
        });
        for (const item of items) texts.set(item.rowId, item.text);
      } catch {
        return texts; // not installed, disabled, or an older version
      }
    }
    return texts;
  }

  /** Reads the thread timeline back from the newest page until every wanted row is found. */
  async function loadRows(thread: string, wanted: Set<string>) {
    const pages: TimelineRow[][] = [];
    const seen = new Set<string>();
    let cursor: { anchorId: string; anchorSeq: number } | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await bb.sdk.threads.timeline({
        threadId: thread,
        segmentLimit: "20",
        deferContent: "true",
        ...(cursor ? { beforeAnchorId: cursor.anchorId, beforeAnchorSeq: String(cursor.anchorSeq) } : {}),
      });
      const rows: TimelineRow[] = [];
      collectRows(response.rows, rows);
      pages.unshift(rows);
      for (const row of rows) if (wanted.has(row.id)) seen.add(row.id);
      cursor = response.timelinePage?.olderCursor ?? null;
      if (seen.size === wanted.size || !cursor) break;
    }

    const found = new Map<string, SourceRow>();
    let question: string | null = null;
    for (const row of pages.flat()) {
      if (row.kind !== "conversation") continue;
      if (row.role === "user") question = row.text;
      else if (row.role === "assistant" && wanted.has(row.id)) {
        found.set(row.id, { seq: row.seq, text: row.text, turnId: row.turnId, question });
      }
    }
    for (const [row, text] of await editedTexts(thread, [...found.keys()])) {
      const source = found.get(row);
      if (source) source.text = text;
    }
    const newest = pages[pages.length - 1] ?? [];
    const latestTurnId = [...newest].reverse().find((row) => row.turnId)?.turnId ?? null;
    return { found, latestTurnId };
  }

  /** Statuses of `rowIds`; starts rewrites the thread still needs when it is enabled. */
  async function ensure(thread: string, rowIds: string[]): Promise<RewriteItem[]> {
    const items = new Map<string, RewriteItem>();
    const unknown: string[] = [];
    for (const row of rowIds) {
      const job = jobs.get(keyOf(thread, row));
      if (job) items.set(row, jobItem(job));
      else if (waiting.get(thread)?.has(row)) items.set(row, { rowId: row, status: "waiting", text: null, error: null });
      else unknown.push(row);
    }

    if (unknown.length > 0) {
      const enabled = isEnabled(thread);
      const [{ found, latestTurnId }, info, { minChars, model, instructions, skillPath }] = await Promise.all([
        loadRows(thread, new Set(unknown)),
        bb.sdk.threads.get({ threadId: thread }),
        settings.get(),
      ]);
      let rules: string | null = null;
      let rulesError: string | null = null;
      try {
        rules = await loadRules(expandHome(skillPath));
      } catch (cause) {
        rulesError = cause instanceof Error ? cause.message : String(cause);
      }
      const turnRunning = info.status === "active";
      for (const row of unknown) {
        const source = found.get(row);
        if (!source || source.text.trim().length < minChars) {
          items.set(row, { rowId: row, status: "skipped", text: null, error: null });
          continue;
        }
        if (rules === null) {
          items.set(row, { rowId: row, status: "error", text: null, error: rulesError });
          continue;
        }
        const hash = hashOf(source, rules, model, instructions);
        const cached = getRewriteStmt.get(thread, row) as { hash: string; text: string } | undefined;
        const failure = failures.get(keyOf(thread, row));
        if (cached?.hash === hash) {
          items.set(row, { rowId: row, status: "done", text: cached.text, error: null });
        } else if (failure?.hash === hash) {
          items.set(row, { rowId: row, status: "error", text: null, error: failure.error });
        } else if (!enabled) {
          items.set(row, { rowId: row, status: "skipped", text: null, error: null });
        } else if (turnRunning && source.turnId !== null && source.turnId === latestTurnId) {
          let rows = waiting.get(thread);
          if (!rows) waiting.set(thread, (rows = new Set()));
          rows.add(row);
          items.set(row, { rowId: row, status: "waiting", text: null, error: null });
        } else {
          items.set(row, enqueue(thread, row, hash, source, rules));
        }
      }
      void pump();
    }
    return rowIds.map((row) => items.get(row)!);
  }

  /** Starts the rewrites that waited for the thread's turn to end. */
  async function flushWaiting(thread: string) {
    const rows = waiting.get(thread);
    if (!rows) return;
    waiting.delete(thread);
    try {
      const items = await ensure(thread, [...rows]);
      for (const item of items) publishItem(thread, item);
    } catch (cause) {
      bb.log.warn(`could not start waiting rewrites in ${thread}: ${String(cause)}`);
    }
  }

  bb.rpc.register(rpcContract, {
    async state({ threadId: thread }) {
      const [{ skillPath }, host] = await Promise.all([settings.get(), hostId()]);
      return {
        enabled: isEnabled(thread),
        skill: host ? { hostId: host, path: expandHome(skillPath) } : null,
      };
    },
    set_enabled({ threadId: thread, enabled }) {
      if (enabled) enableStmt.run(thread, Date.now());
      else {
        disableStmt.run(thread);
        cancelThread(thread);
      }
      publish({ threadId: thread, kind: "enabled", enabled });
      return { enabled };
    },
    async rewrites({ threadId: thread, rowIds }) {
      return { items: await ensure(thread, rowIds) };
    },
    async prefetch({ threadId: thread }) {
      const cached = threadRewritesStmt.all(thread) as { rowId: string; hash: string; text: string }[];
      if (cached.length === 0) return { items: [] };
      const { model, instructions, skillPath } = await settings.get();
      let rules: string;
      try {
        rules = await loadRules(expandHome(skillPath));
      } catch {
        return { items: [] };
      }
      const { found } = await loadRows(thread, new Set(cached.map((row) => row.rowId)));
      const items: RewriteItem[] = [];
      for (const row of cached) {
        const source = found.get(row.rowId);
        if (source && hashOf(source, rules, model, instructions) === row.hash) {
          items.push({ rowId: row.rowId, status: "done", text: row.text, error: null });
        }
      }
      return { items };
    },
    async source_changed({ threadId: thread, rowId: row }) {
      const key = keyOf(thread, row);
      failures.delete(key);
      waiting.get(thread)?.delete(row);
      const job = jobs.get(key);
      if (job) {
        job.controller.abort();
        const index = pending.indexOf(job);
        if (index >= 0) pending.splice(index, 1);
        finish(job);
      }
      const [item] = await ensure(thread, [row]);
      publishItem(thread, item);
      return { ok: true };
    },
    async retry({ threadId: thread, rowId: row }) {
      const key = keyOf(thread, row);
      failures.delete(key);
      if (!jobs.has(key)) deleteRewriteStmt.run(thread, row);
      const [item] = await ensure(thread, [row]);
      return item;
    },
  });

  bb.events.on("thread.idle", ({ thread }) => void flushWaiting(thread.id));
  bb.events.on("thread.failed", ({ thread }) => void flushWaiting(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    cancelThread(thread.id);
    disableStmt.run(thread.id);
    deleteThreadRewritesStmt.run(thread.id);
  });

  bb.onDispose(() => {
    pending.length = 0;
    for (const job of jobs.values()) {
      job.controller.abort();
      finish(job);
    }
  });
}
