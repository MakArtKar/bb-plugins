// The last turns of a thread as text, for an agent that was not there.

import { isRecord, rowTurnId, type ThreadEventRow } from "../shared/records.ts";
import type { EventsReader } from "../share/feed.ts";
import { parseReplayMarker } from "../shared/wire.ts";

export interface PastTurn {
  turnId: string;
  /** The seq of the turn's start. */
  seq: number;
  asked: string;
  answered: string;
  ended: boolean;
  /** In a copy of a teammate's thread: who wrote the turn. Null for a message typed in this bb. */
  by: string | null;
}

export interface PastTurns {
  turns: PastTurn[];
  /** Older turns were left out. */
  cut: boolean;
  lastSeq: number;
}

const TYPES: [string, ...string[]] = ["client/turn/requested", "turn/started", "turn/input/accepted", "item/completed", "turn/completed"];
const MAX_PAGES = 30;

/** Everything people typed in a request; agent-only parts are left out. */
export function visibleText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input
    .map((part) => {
      if (!isRecord(part) || part.visibility === "agent-only") return "";
      if (part.type === "text") return String(part.text ?? "");
      if (part.type === "image" || part.type === "localImage") return "[image]";
      return part.type === "localFile" ? "[file]" : "";
    })
    .filter((text) => text !== "")
    .join("\n")
    .trim();
}

/** Who wrote a message that this plugin sent into a copy; null for any other message. */
export function markedWriter(input: unknown): string | null {
  if (!Array.isArray(input)) return null;
  for (const part of input) {
    if (!isRecord(part) || part.visibility !== "agent-only" || typeof part.text !== "string") continue;
    const marker = parseReplayMarker(part.text);
    if (marker !== null) return marker.by;
  }
  return null;
}

/** Turns after `afterSeq`, the newest first to be kept when the text is longer than `maxChars`. */
export async function pastTurns(
  events: EventsReader,
  threadId: string,
  options: { afterSeq?: number; maxChars: number },
): Promise<PastTurns> {
  const afterSeq = options.afterSeq ?? 0;
  const requests = new Map<string, string>();
  const writers = new Map<string, string>();
  const accepted = new Map<string, string[]>();
  const answers = new Map<string, string>();
  const ended = new Set<string>();
  const started: Array<{ turnId: string; seq: number }> = [];
  let before: number | undefined;
  let lastSeq = afterSeq;
  let chars = 0;
  let cut = false;
  let size = 100;
  for (let pages = 0; ; pages += 1) {
    let page: readonly ThreadEventRow[];
    try {
      page = await events.list({ threadId, order: "desc", limit: size, types: TYPES, ...(before === undefined ? {} : { beforeSeq: before }) });
    } catch (error) {
      if (size === 1) throw error;
      size = Math.max(1, Math.floor(size / 5)); // a page of large records: read fewer at a time
      continue;
    }
    for (const row of page) {
      if (row.seq <= afterSeq) break;
      lastSeq = Math.max(lastSeq, row.seq);
      const data = isRecord(row.data) ? row.data : {};
      const turnId = rowTurnId(row);
      if (row.type === "client/turn/requested") {
        const text = visibleText(data.input);
        chars += text.length;
        requests.set(String(data.requestId), text);
        const by = markedWriter(data.input);
        if (by !== null) writers.set(String(data.requestId), by);
      } else if (turnId === null) {
        continue;
      } else if (row.type === "turn/completed") {
        ended.add(turnId);
      } else if (row.type === "turn/input/accepted") {
        accepted.set(turnId, [String(data.clientRequestId), ...(accepted.get(turnId) ?? [])]);
      } else if (row.type === "turn/started") {
        if (data.parentToolCallId === undefined) started.unshift({ turnId, seq: row.seq });
      } else if (isRecord(data.item) && data.item.type === "agentMessage" && data.item.parentToolCallId === undefined && typeof data.item.text === "string") {
        chars += data.item.text.length;
        answers.set(turnId, [data.item.text, answers.get(turnId) ?? ""].filter((text) => text !== "").join("\n\n"));
      }
    }
    const oldest = page[page.length - 1];
    if (oldest === undefined || page.length < size || oldest.seq <= afterSeq) break;
    before = oldest.seq;
    if (chars > options.maxChars || pages >= MAX_PAGES) {
      cut = true;
      break;
    }
  }
  const turns = started.map(({ turnId, seq }) => ({
    turnId,
    seq,
    asked: (accepted.get(turnId) ?? []).map((id) => requests.get(id) ?? "").filter((text) => text !== "").join("\n\n"),
    answered: answers.get(turnId) ?? "",
    ended: ended.has(turnId),
    by: writers.get(accepted.get(turnId)?.[0] ?? "") ?? null,
  }));
  let total = 0;
  const kept: PastTurn[] = [];
  for (const turn of [...turns].reverse()) {
    const room = options.maxChars - total;
    if (room <= 0) {
      cut = true;
      break;
    }
    const asked = clip(turn.asked, room);
    const answered = clip(turn.answered, Math.max(200, room - asked.length));
    total += asked.length + answered.length;
    kept.unshift({ ...turn, asked, answered });
  }
  return { turns: kept, cut, lastSeq };
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[cut]`;
}

/** `writer` names who asked in each turn. */
export function transcriptText(turns: readonly PastTurn[], writer: (turn: PastTurn) => string): string {
  return turns
    .map((turn) => {
      const name = writer(turn);
      const lines: string[] = [];
      if (turn.asked !== "") lines.push(`${name}: ${turn.asked}`);
      if (turn.answered !== "") lines.push(`${name}'s agent: ${turn.answered}`);
      return lines.join("\n\n");
    })
    .filter((text) => text !== "")
    .join("\n\n---\n\n");
}
