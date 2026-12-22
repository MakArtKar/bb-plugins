// bb thread events -> the records teammates get: only what a mirror shows,
// with secrets masked.

import { MIRRORED_EVENT_TYPES } from "../mirror/replay.ts";
import { maskDeep, maskSecrets } from "./secrets.ts";
import type { SharedRecord } from "./wire.ts";

/** One row of `threads.events.list`. */
export interface ThreadEventRow {
  seq: number;
  type: string;
  scope?: { kind: string; turnId?: string | undefined } | null | undefined;
  data?: unknown;
}

export const RECORD_TYPES = [...MIRRORED_EVENT_TYPES] as [string, ...string[]];

/** Text that arrives in pieces; the finished item repeats it whole. */
export const DELTA_TYPES: ReadonlySet<string> = new Set([
  "item/agentMessage/delta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/plan/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
]);

const DROPPED_KEYS = new Set(["providerThreadId", "threadId", "scope", "type", "providerCheckpointId"]);
/** Items whose text is code, a diff or command output. */
const CODE_ITEMS = new Set(["commandExecution", "fileChange", "fileRead", "search"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function baseName(path: unknown): string | undefined {
  return typeof path === "string" ? path.split(/[\\/]/u).pop() : undefined;
}

/**
 * The parts of a message a teammate sees: visible text and attachment names.
 * Agent-only context and the attachments themselves stay home.
 */
export function shareableInput(input: unknown): unknown[] {
  if (!Array.isArray(input)) return [];
  const out: unknown[] = [];
  for (const part of input) {
    if (!isRecord(part) || part.visibility === "agent-only") continue;
    if (part.type === "text" && typeof part.text === "string") {
      out.push({ type: "text", text: maskSecrets(part.text) });
    } else if (part.type === "image") {
      out.push({ type: "image" });
    } else if (part.type === "localImage" || part.type === "localFile") {
      const name = typeof part.name === "string" ? part.name : baseName(part.path);
      out.push({ type: part.type, ...(name === undefined ? {} : { name: maskSecrets(name) }) });
    }
  }
  return out;
}

export function rowTurnId(row: ThreadEventRow): string | null {
  return row.scope?.kind === "turn" && typeof row.scope.turnId === "string" ? row.scope.turnId : null;
}

/**
 * bb hides an agent's question from the timeline and shows a form instead.
 * Teammates get no form, so for them the question stays a visible step.
 */
function showQuestion(data: Record<string, unknown>): void {
  const { item } = data;
  if (!isRecord(item) || item.type !== "toolCall" || !isRecord(item.presentation) || item.presentation.suppress !== true) return;
  const questions = isRecord(item.arguments) ? item.arguments.questions : undefined;
  const [first] = Array.isArray(questions) ? questions : [];
  if (!isRecord(first) || typeof first.question !== "string") return;
  data.item = { ...item, presentation: { ...item.presentation, suppress: false, title: first.question.slice(0, 200) } };
}

/** The record a teammate gets for one event; null for events a mirror never needs. Deltas pass unmasked: see ThreadFeed. */
export function rowToRecord(row: ThreadEventRow): SharedRecord | null {
  if (!MIRRORED_EVENT_TYPES.has(row.type) || !isRecord(row.data)) return null;
  if (row.type === "client/turn/requested") {
    return {
      seq: row.seq,
      type: row.type,
      turnId: null,
      data: { requestId: row.data.requestId ?? null, input: shareableInput(row.data.input) },
    };
  }
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row.data)) if (!DROPPED_KEYS.has(key)) data[key] = value;
  showQuestion(data);
  const turnId = rowTurnId(row);
  if (DELTA_TYPES.has(row.type)) return { seq: row.seq, type: row.type, turnId, data };
  const code = isRecord(data.item) ? CODE_ITEMS.has(String(data.item.type)) : row.type === "turn/diff/updated";
  return { seq: row.seq, type: row.type, turnId, data: maskDeep(data, { code }) as Record<string, unknown> };
}
