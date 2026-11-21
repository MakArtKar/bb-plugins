// bb-plugin-modify-inplace — change a fragment of an agent reply in place.
//
// "Modify inplace" in the text-selection menu opens a small chat. Its first
// message forks the thread into a hidden side thread: the same agent with the
// same conversation, seeded (agent-only) with the reply and the selected
// fragment. That agent changes the reply with the `modify_message_in_place`
// tool, which only these forks get. Each change is stored here as a version
// of the reply; the frontend shows the latest version in place of the
// original, which bb itself never changes. A pill in the thread's composer
// tells the thread's own agent about the edits with the user's next message.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { applyEdits, assistantRowKey, buildAgentNote, buildSeed, type MessageChange } from "./lib/edits";
import { MENTION_PROVIDER, UPDATES_CHANNEL, type EditedMessage, type UpdatePayload } from "./lib/shared";

const threadId = z.string().min(1).max(200);
const rowId = z.string().min(1).max(500);
const editedSchema = z.object({
  threadId: z.string(),
  rowId: z.string(),
  text: z.string().nullable(),
  versions: z.number(),
  forkId: z.string().nullable(),
  summary: z.string().nullable(),
});

export const rpcContract = defineRpcContract({
  /** Forks the thread for an edit chat and sends the user's first remark. */
  start: {
    input: z.object({
      threadId,
      rowId,
      sourceSeqEnd: z.number().int().nonnegative().nullable(),
      selectedText: z.string().trim().min(1).max(20_000),
      /** The clean-answers rewrite the selection was made in, as shown. */
      rewriteText: z.string().max(40_000).nullable().default(null),
      remark: z.string().trim().min(1).max(20_000),
    }),
    output: z.object({ forkId: z.string() }),
  },
  /** The user archived the edit chat: archive its fork now, or once its turn ends. */
  archive: {
    input: z.object({ forkId: threadId }),
    output: z.object({ archived: z.boolean() }),
  },
  /** Whether an edit chat was archived, for a side panel tab opened earlier. */
  session: {
    input: z.object({ forkId: threadId }),
    output: z.object({ known: z.boolean(), archived: z.boolean() }),
  },
  /** Every edited message of a thread. */
  /** Current edited texts of the given messages; clean-answers rewrites these instead of the originals. */
  edited_texts: {
    input: z.object({ threadId, rowIds: z.array(rowId).max(200) }),
    output: z.object({ items: z.array(z.object({ rowId: z.string(), text: z.string() })) }),
  },
  thread_edits: {
    input: z.object({ threadId }),
    output: z.object({ items: z.array(editedSchema) }),
  },
  /** Drops the latest edit step of a message. */
  undo: {
    input: z.object({ threadId, rowId }),
    output: editedSchema,
  },
  /** Drops every edit of a message: the original shows again. */
  revert: {
    input: z.object({ threadId, rowId }),
    output: editedSchema,
  },
});

/** Timeline pages to read back when looking for a message. */
const MAX_PAGES = 40;
/** The full reply goes back to the agent after an edit up to this length. */
const ECHO_LIMIT = 20_000;
const TOOL_NAME = "modify_message_in_place";
const CLEAN_ANSWERS = "clean-answers";

interface TimelineRow {
  id: string;
  kind: string;
  role: string | null;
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
        text: typeof row.text === "string" ? row.text : "",
        turnId: typeof row.turnId === "string" ? row.turnId : null,
      });
    }
    for (const nested of Object.values(row)) {
      if (Array.isArray(nested)) collectRows(nested, out);
    }
  }
}

/** Normalizes a row id the way the frontend keys messages. */
function keyOf(row: string): string {
  return assistantRowKey(row)?.rowId ?? row;
}

function isSessionUnavailable(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "fork_source_session_unavailable";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface SessionRow {
  forkId: string;
  threadId: string;
  rowId: string;
  closedAt: number | null;
  archivedAt: number | null;
}

interface MessageRow {
  original: string;
  reported: string | null;
}

interface VersionRow {
  id: number;
  text: string;
  forkId: string;
  summary: string;
}

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE sessions (
      fork_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      row_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      closed_at INTEGER,
      archived_at INTEGER
    );
    CREATE INDEX sessions_thread ON sessions(thread_id);
    CREATE TABLE messages (
      thread_id TEXT NOT NULL,
      row_id TEXT NOT NULL,
      original TEXT NOT NULL,
      reported TEXT,
      PRIMARY KEY (thread_id, row_id)
    );
    CREATE TABLE versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      row_id TEXT NOT NULL,
      fork_id TEXT NOT NULL,
      text TEXT NOT NULL,
      edits TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX versions_message ON versions(thread_id, row_id, id);`,
  ]);

  const getSession = db.prepare(
    `SELECT fork_id AS forkId, thread_id AS threadId, row_id AS rowId, closed_at AS closedAt, archived_at AS archivedAt
     FROM sessions WHERE fork_id = ?`,
  );
  const putSession = db.prepare(`INSERT INTO sessions (fork_id, thread_id, row_id, created_at) VALUES (?, ?, ?, ?)`);
  const closeSession = db.prepare(`UPDATE sessions SET closed_at = ? WHERE fork_id = ? AND closed_at IS NULL`);
  const markArchived = db.prepare(`UPDATE sessions SET archived_at = ? WHERE fork_id = ?`);
  const sweepable = db.prepare(`SELECT fork_id AS forkId FROM sessions WHERE archived_at IS NULL AND closed_at IS NOT NULL`);
  const getMessage = db.prepare(`SELECT original, reported FROM messages WHERE thread_id = ? AND row_id = ?`);
  const putMessage = db.prepare(`INSERT OR IGNORE INTO messages (thread_id, row_id, original) VALUES (?, ?, ?)`);
  const setReported = db.prepare(`UPDATE messages SET reported = ? WHERE thread_id = ? AND row_id = ?`);
  const threadMessages = db.prepare(`SELECT row_id AS rowId, original, reported FROM messages WHERE thread_id = ?`);
  const latestVersion = db.prepare(
    `SELECT id, text, fork_id AS forkId, summary FROM versions WHERE thread_id = ? AND row_id = ? ORDER BY id DESC LIMIT 1`,
  );
  const countVersions = db.prepare(`SELECT COUNT(*) AS n FROM versions WHERE thread_id = ? AND row_id = ?`);
  const putVersion = db.prepare(
    `INSERT INTO versions (thread_id, row_id, fork_id, text, edits, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const deleteVersion = db.prepare(`DELETE FROM versions WHERE id = ?`);
  const deleteVersions = db.prepare(`DELETE FROM versions WHERE thread_id = ? AND row_id = ?`);
  const deleteThread = [
    db.prepare(`DELETE FROM versions WHERE thread_id = ?`),
    db.prepare(`DELETE FROM messages WHERE thread_id = ?`),
    db.prepare(`DELETE FROM sessions WHERE thread_id = ?`),
  ];

  const sessionOf = (fork: string) => getSession.get(fork) as SessionRow | undefined;

  function stateOf(thread: string, row: string): EditedMessage {
    const latest = latestVersion.get(thread, row) as VersionRow | undefined;
    const { n } = countVersions.get(thread, row) as { n: number };
    return {
      threadId: thread,
      rowId: row,
      text: latest?.text ?? null,
      versions: n,
      forkId: latest?.forkId ?? null,
      summary: latest?.summary ?? null,
    };
  }

  /** The text the user sees now: the latest version, else the original. */
  function currentText(thread: string, row: string): string | null {
    const latest = latestVersion.get(thread, row) as VersionRow | undefined;
    if (latest) return latest.text;
    return (getMessage.get(thread, row) as MessageRow | undefined)?.original ?? null;
  }

  function publish(state: EditedMessage) {
    const payload: UpdatePayload = { kind: "message", message: state };
    bb.realtime.publish(UPDATES_CHANNEL, payload);
    // clean-answers rewrites the edited text: ask it to rewrite this message again.
    bb.sdk.plugins
      .callRpc({
        pluginId: CLEAN_ANSWERS,
        method: "source_changed",
        input: { threadId: state.threadId, rowId: state.rowId },
        outputSchema: z.unknown(),
      })
      .catch((cause: unknown) => bb.log.debug(`clean-answers not told about ${state.rowId}: ${message(cause)}`));
  }

  /** Finds one assistant message in the thread timeline, newest pages first. */
  async function findMessage(thread: string, row: string) {
    let cursor: { anchorId: string; anchorSeq: number } | null = null;
    let latestTurnId: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await bb.sdk.threads.timeline({
        threadId: thread,
        segmentLimit: "20",
        deferContent: "true",
        ...(cursor ? { beforeAnchorId: cursor.anchorId, beforeAnchorSeq: String(cursor.anchorSeq) } : {}),
      });
      const rows: TimelineRow[] = [];
      collectRows(response.rows, rows);
      if (page === 0) latestTurnId = [...rows].reverse().find((entry) => entry.turnId)?.turnId ?? null;
      const found = rows.find((entry) => entry.kind === "conversation" && entry.role === "assistant" && keyOf(entry.id) === row);
      if (found) return { text: found.text, turnId: found.turnId, latestTurnId };
      cursor = response.timelinePage?.olderCursor ?? null;
      if (!cursor) break;
    }
    return null;
  }

  async function archive(fork: string) {
    try {
      const info = await bb.sdk.threads.get({ threadId: fork });
      if (info.status === "active") return false;
      if (info.archivedAt === null) await bb.sdk.threads.archive({ threadId: fork });
      markArchived.run(Date.now(), fork);
      return true;
    } catch (cause) {
      bb.log.warn(`could not archive edit chat ${fork}: ${message(cause)}`);
      return false;
    }
  }

  bb.rpc.register(rpcContract, {
    async start({ threadId: thread, rowId: rawRow, sourceSeqEnd, selectedText, rewriteText, remark }) {
      const row = keyOf(rawRow);
      const [found, info] = await Promise.all([findMessage(thread, row), bb.sdk.threads.get({ threadId: thread })]);
      if (!found) throw new Error("This reply was not found in the thread.");
      if (info.status === "active" && found.turnId !== null && found.turnId === found.latestTurnId) {
        throw new Error("The agent is still writing this reply. Try again when the turn ends.");
      }
      putMessage.run(thread, row, found.text);
      const current = currentText(thread, row) ?? found.text;
      const seed = buildSeed({ current, selection: selectedText, edited: current !== found.text, rewrite: rewriteText });

      const request = {
        sourceThreadId: thread,
        lifecycleOwnerThreadId: thread,
        visibility: "hidden" as const,
        title: "Modify inplace",
        agentContextSeed: [{ type: "text" as const, text: seed, mentions: [], visibility: "agent-only" as const }],
        // The remark goes with the fork, so its first turn starts with the
        // thread. A send right after the fork lands while the session is still
        // being set up, and bb 0.46 leaves such a message queued for good.
        input: [{ type: "text" as const, text: remark, mentions: [] }],
        pluginMetadata: { sourceThreadId: thread, rowId: row },
      };
      let fork: { id: string };
      try {
        fork = await bb.sdk.threads.fork({ ...request, ...(sourceSeqEnd !== null ? { sourceSeqEnd } : {}) });
      } catch (cause) {
        if (sourceSeqEnd === null || !isSessionUnavailable(cause)) throw cause;
        fork = await bb.sdk.threads.fork(request);
      }
      putSession.run(fork.id, thread, row, Date.now());
      return { forkId: fork.id };
    },

    async archive({ forkId }) {
      const session = sessionOf(forkId);
      if (!session) return { archived: false };
      closeSession.run(Date.now(), forkId);
      if (session.archivedAt !== null) return { archived: true };
      return { archived: await archive(forkId) };
    },

    session({ forkId }) {
      const session = sessionOf(forkId);
      return { known: session !== undefined, archived: session !== undefined && session.closedAt !== null };
    },

    edited_texts({ threadId: thread, rowIds }) {
      const items: { rowId: string; text: string }[] = [];
      for (const raw of rowIds) {
        const latest = latestVersion.get(thread, keyOf(raw)) as VersionRow | undefined;
        if (latest) items.push({ rowId: raw, text: latest.text });
      }
      return { items };
    },

    thread_edits({ threadId: thread }) {
      const rows = threadMessages.all(thread) as { rowId: string }[];
      return { items: rows.map(({ rowId: row }) => stateOf(thread, row)).filter((item) => item.versions > 0) };
    },

    undo({ threadId: thread, rowId: rawRow }) {
      const row = keyOf(rawRow);
      const latest = latestVersion.get(thread, row) as VersionRow | undefined;
      if (latest) deleteVersion.run(latest.id);
      const state = stateOf(thread, row);
      publish(state);
      return state;
    },

    revert({ threadId: thread, rowId: rawRow }) {
      const row = keyOf(rawRow);
      deleteVersions.run(thread, row);
      const state = stateOf(thread, row);
      publish(state);
      return state;
    },
  });

  bb.agents.registerTool({
    name: TOOL_NAME,
    description:
      "Change the reply the user is editing in this Modify inplace chat. Each edit replaces one exact, unique piece of the reply's current text. The edits apply in order; the result replaces the reply on the user's screen.",
    instructions:
      "This is a Modify inplace chat: the user wants one of your earlier replies changed in place. Make every change to that reply with modify_message_in_place, keep the rest of the reply unchanged, and answer in one or two short sentences.",
    presentation: { label: { pending: "Editing the reply", completed: "Edited the reply" }, icon: { glyph: "Edit" } },
    parameters: z.object({
      edits: z
        .array(
          z.object({
            find: z.string().min(1).describe("Exact text from the current reply to replace. It must occur once; add surrounding words if needed."),
            replace: z.string().describe("The new text, in the reply's language and Markdown format. Empty removes the text."),
          }),
        )
        .min(1)
        .max(30),
      summary: z.string().trim().min(1).max(300).describe("One short sentence in the user's language: what changed."),
    }),
    async execute({ edits, summary }, { threadId: fork, signal }) {
      let session = sessionOf(fork);
      // The fork's first turn starts before start() records the session.
      for (let attempt = 0; !session && attempt < 20 && !signal.aborted; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        session = sessionOf(fork);
      }
      if (!session) {
        return { content: [{ type: "text", text: "This tool works only in a Modify inplace chat." }], isError: true };
      }
      const current = currentText(session.threadId, session.rowId);
      if (current === null) {
        return { content: [{ type: "text", text: "The reply is no longer known to the plugin." }], isError: true };
      }
      const result = applyEdits(current, edits);
      if (!result.ok) {
        // Another edit chat may have changed the reply meanwhile: show its text now.
        const now = current.length <= ECHO_LIMIT ? `\n\nThe reply's current text:\n<reply>\n${current}\n</reply>` : "";
        return { content: [{ type: "text", text: `${result.error}${now}` }], isError: true };
      }
      putVersion.run(session.threadId, session.rowId, fork, result.text, JSON.stringify(edits), summary, Date.now());
      publish(stateOf(session.threadId, session.rowId));
      const echo =
        result.text.length <= ECHO_LIMIT
          ? `The reply now reads:\n<reply>\n${result.text}\n</reply>`
          : "The reply is long, so its new text is not repeated here.";
      return `Applied ${edits.length} edit${edits.length === 1 ? "" : "s"}; the user sees the new text now. ${echo}`;
    },
  });

  // The edit tool exists only in this plugin's edit chats.
  bb.agents.configure((context) => {
    const ours =
      (context.origin.kind === "fork" && context.origin.pluginId === bb.pluginId) ||
      sessionOf(context.thread.id) !== undefined;
    return { tools: ours ? [TOOL_NAME] : [], skills: [] };
  });

  // The pill the frontend puts in the thread's composer after an edit. At send
  // time it turns into an agent-only note with what changed since the agent
  // was last told.
  function pendingChanges(thread: string): { rowId: string; change: MessageChange }[] {
    const rows = threadMessages.all(thread) as ({ rowId: string } & MessageRow)[];
    return rows
      .map((entry) => ({
        rowId: entry.rowId,
        change: { before: entry.reported ?? entry.original, after: currentText(thread, entry.rowId) ?? entry.original },
      }))
      .filter(({ change }) => change.before !== change.after);
  }

  bb.ui.registerMentionProvider({
    id: MENTION_PROVIDER,
    label: "Modify inplace",
    search({ threadId: thread, query }) {
      if (!thread || !"edits of replies".includes(query.trim().toLowerCase())) return [];
      const pending = pendingChanges(thread);
      if (pending.length === 0) return [];
      return [
        {
          id: thread,
          title: "Edits of replies",
          subtitle: `Tell the agent about ${pending.length} edited repl${pending.length === 1 ? "y" : "ies"}`,
          icon: "Edit",
        },
      ];
    },
    resolve(rawId) {
      // The host may pass the namespaced wire id "<provider>:<item>".
      const itemId = rawId.startsWith(`${MENTION_PROVIDER}:`) ? rawId.slice(MENTION_PROVIDER.length + 1) : rawId;
      try {
        const pending = pendingChanges(itemId);
        const note = buildAgentNote(pending.map(({ change }) => change));
        for (const { rowId: row, change } of pending) setReported.run(change.after, itemId, row);
        return { context: note };
      } catch (cause) {
        bb.log.warn(`could not build the edit note for ${itemId}: ${message(cause)}`);
        return { context: "[Modify inplace] The user edited some of your replies in place; the details could not be loaded." };
      }
    },
  });

  // An archived chat whose agent was still answering is archived once it is idle.
  const archiveIfClosed = async (fork: string) => {
    const session = sessionOf(fork);
    if (session && session.closedAt !== null && session.archivedAt === null) await archive(fork);
  };
  bb.events.on("thread.idle", ({ thread }) => archiveIfClosed(thread.id));
  bb.events.on("thread.failed", ({ thread }) => archiveIfClosed(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    for (const statement of deleteThread) statement.run(thread.id);
  });

  // Chats archived by the user while the plugin was down or the thread busy.
  bb.background.schedule("archive-edit-chats", "17 * * * *", async () => {
    const rows = sweepable.all() as { forkId: string }[];
    for (const { forkId } of rows) await archive(forkId);
  });
}
