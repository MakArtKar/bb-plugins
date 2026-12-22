// Copies of teammates' threads: what was pulled from the author and what the
// mirror thread has already shown.

import type { SqlDatabase } from "../plugin/db.ts";
import { visibleText } from "../turns/transcript.ts";
import type { SharedRecord, SharedThread } from "../shared/wire.ts";

/** A turn handed to the mirror agent. */
export interface Replay {
  id: string;
  rootTurnId: string;
  startSeq: number;
  /** The mirror agent reads records after this seq. */
  fromSeq: number;
  inputRequestId: string | null;
  sentAt: number;
  /** Last time the mirror agent asked for records, and the seq it had reached. */
  askedAt: number | null;
  askedSeq: number;
  /** The message was typed here: the key of the turn this bb asked the author for. */
  typedKey: string | null;
  /** bb's id for that message in the mirror thread. */
  typedRequest: string | null;
  /** Shown before an earlier turn, because the user pressed "Send now". */
  early: boolean;
}

export interface Mirror {
  memberId: string;
  sourceId: string;
  mirrorId: string | null;
  thread: SharedThread;
  /** The title the mirror thread has now. */
  title: string | null;
  /**
   * active: follows the author. archived: the author archived or hid the
   * thread. gone: the author or this bb's user deleted it; never made again.
   */
  state: "active" | "archived" | "gone";
  /** The author's records up to this seq are stored here. */
  pulledSeq: number;
  /** Turns that start at or before this seq were handed to the mirror. */
  shownStart: number;
  /** Where the last handed-over turn ended. */
  shownEnd: number;
  replay: Replay | null;
  /** Later turns that were shown before `shownStart` reached them. */
  shownEarly: string[];
  /** A turn cut short because its author went offline: show the rest later. */
  resume: { rootTurnId: string; startSeq: number; fromSeq: number } | null;
}

export interface NextTurn {
  turnId: string;
  startSeq: number;
  inputRequestId: string | null;
  text: string;
  ended: boolean;
}

interface RecordRow {
  seq: number;
  type: string;
  turn_id: string | null;
  data: string;
}

function toRecord(row: RecordRow): SharedRecord {
  return { seq: row.seq, type: row.type, turnId: row.turn_id, data: JSON.parse(row.data) as Record<string, unknown> };
}

export class MirrorStore {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  // ---- mirrors ------------------------------------------------------------------

  private read(row: unknown): Mirror | null {
    return row === undefined ? null : (JSON.parse((row as { json: string }).json) as Mirror);
  }

  get(memberId: string, sourceId: string): Mirror | null {
    return this.read(this.db.prepare("SELECT json FROM mirrors WHERE member_id = ? AND source_id = ?").get(memberId, sourceId));
  }

  byThread(mirrorId: string): Mirror | null {
    return this.read(this.db.prepare("SELECT json FROM mirrors WHERE mirror_id = ?").get(mirrorId));
  }

  byReplay(replayId: string): Mirror | null {
    return this.all().find((mirror) => mirror.replay?.id === replayId) ?? null;
  }

  all(memberId?: string): Mirror[] {
    const rows =
      memberId === undefined
        ? this.db.prepare("SELECT json FROM mirrors").all()
        : this.db.prepare("SELECT json FROM mirrors WHERE member_id = ?").all(memberId);
    return rows.map((row) => this.read(row)!);
  }

  save(mirror: Mirror): void {
    this.db
      .prepare(
        `INSERT INTO mirrors (member_id, source_id, mirror_id, json) VALUES (?, ?, ?, ?)
         ON CONFLICT (member_id, source_id) DO UPDATE SET mirror_id = excluded.mirror_id, json = excluded.json`,
      )
      .run(mirror.memberId, mirror.sourceId, mirror.mirrorId, JSON.stringify(mirror));
  }

  // ---- records --------------------------------------------------------------------

  addRecords(memberId: string, sourceId: string, records: readonly SharedRecord[]): void {
    const insert = this.db.prepare("INSERT OR REPLACE INTO records (member_id, source_id, seq, type, turn_id, data) VALUES (?, ?, ?, ?, ?, ?)");
    for (const record of records) insert.run(memberId, sourceId, record.seq, record.type, record.turnId, JSON.stringify(record.data));
  }

  records(memberId: string, sourceId: string, afterSeq: number, limit: number): SharedRecord[] {
    return (
      this.db
        .prepare("SELECT seq, type, turn_id, data FROM records WHERE member_id = ? AND source_id = ? AND seq > ? ORDER BY seq LIMIT ?")
        .all(memberId, sourceId, afterSeq, limit) as RecordRow[]
    ).map(toRecord);
  }

  dropRecords(memberId: string, sourceId: string): void {
    this.db.prepare("DELETE FROM records WHERE member_id = ? AND source_id = ?").run(memberId, sourceId);
  }

  /** Forget records the mirror thread already shows. Requests stay a while: a later turn may be opened by one. */
  prune(memberId: string, sourceId: string, throughSeq: number): void {
    this.db
      .prepare("DELETE FROM records WHERE member_id = ? AND source_id = ? AND seq <= ? AND type <> 'client/turn/requested'")
      .run(memberId, sourceId, throughSeq);
    this.db
      .prepare("DELETE FROM records WHERE member_id = ? AND source_id = ? AND seq <= ? AND type = 'client/turn/requested'")
      .run(memberId, sourceId, throughSeq - 2000);
  }

  endOfTurn(memberId: string, sourceId: string, turnId: string): number | null {
    const row = this.db
      .prepare("SELECT seq FROM records WHERE member_id = ? AND source_id = ? AND type = 'turn/completed' AND turn_id = ? LIMIT 1")
      .get(memberId, sourceId, turnId) as { seq: number } | undefined;
    return row?.seq ?? null;
  }

  /** Whether the turn ended and has nothing to show after this seq. */
  isShown(mirror: Mirror, turnId: string, afterSeq: number): boolean {
    const end = this.endOfTurn(mirror.memberId, mirror.sourceId, turnId);
    if (end === null) return false;
    const more = this.db
      .prepare("SELECT 1 FROM records WHERE member_id = ? AND source_id = ? AND seq > ? AND seq < ? AND type LIKE 'item/%' LIMIT 1")
      .get(mirror.memberId, mirror.sourceId, afterSeq, end);
    return more === undefined;
  }

  /** The first turn after `mirror.shownStart` that can be shown: its message is known, it is at work, or it has ended. */
  nextTurn(mirror: Mirror): NextTurn | null {
    const { memberId, sourceId } = mirror;
    const starts = this.db
      .prepare("SELECT seq, type, turn_id, data FROM records WHERE member_id = ? AND source_id = ? AND type = 'turn/started' AND seq > ? ORDER BY seq LIMIT 50")
      .all(memberId, sourceId, mirror.shownStart) as RecordRow[];
    const start = starts.map(toRecord).find(
      (record) => record.turnId !== null && record.data.parentToolCallId === undefined && !mirror.shownEarly.includes(record.turnId),
    );
    return start === undefined ? null : this.describe(mirror, start);
  }

  /** A turn by its id, once its start has arrived. */
  turn(mirror: Mirror, turnId: string): NextTurn | null {
    const row = this.db
      .prepare("SELECT seq, type, turn_id, data FROM records WHERE member_id = ? AND source_id = ? AND type = 'turn/started' AND turn_id = ? LIMIT 1")
      .get(mirror.memberId, mirror.sourceId, turnId) as RecordRow | undefined;
    return row === undefined ? null : this.describe(mirror, toRecord(row));
  }

  private describe(mirror: Mirror, start: SharedRecord): NextTurn | null {
    const { memberId, sourceId } = mirror;
    const turnId = start.turnId!;
    const ended = this.endOfTurn(memberId, sourceId, turnId) !== null;
    const accepted = this.db
      .prepare("SELECT seq, type, turn_id, data FROM records WHERE member_id = ? AND source_id = ? AND type = 'turn/input/accepted' AND turn_id = ? ORDER BY seq LIMIT 1")
      .get(memberId, sourceId, turnId) as RecordRow | undefined;
    if (accepted !== undefined) {
      const requestId = String(toRecord(accepted).data.clientRequestId);
      const request = this.request(memberId, sourceId, requestId);
      // A message sent after the turn began joined it; the replay shows it in its place.
      if (request !== null && request.seq < start.seq) {
        return { turnId, startSeq: start.seq, inputRequestId: requestId, text: visibleText(request.data.input), ended };
      }
      return { turnId, startSeq: start.seq, inputRequestId: null, text: "", ended };
    }
    const working = this.db
      .prepare("SELECT 1 FROM records WHERE member_id = ? AND source_id = ? AND type = 'item/started' AND seq > ? LIMIT 1")
      .get(memberId, sourceId, start.seq);
    return ended || working !== undefined ? { turnId, startSeq: start.seq, inputRequestId: null, text: "", ended } : null;
  }

  private request(memberId: string, sourceId: string, requestId: string): SharedRecord | null {
    const row = this.db
      .prepare(
        "SELECT seq, type, turn_id, data FROM records WHERE member_id = ? AND source_id = ? AND type = 'client/turn/requested' AND json_extract(data, '$.requestId') = ? LIMIT 1",
      )
      .get(memberId, sourceId, requestId) as RecordRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  // ---- projects the mirrors live in ----------------------------------------------------

  project(memberId: string): { projectId: string; name: string } | null {
    const row = this.db.prepare("SELECT project_id, name FROM member_projects WHERE member_id = ?").get(memberId) as
      | { project_id: string; name: string }
      | undefined;
    return row === undefined ? null : { projectId: row.project_id, name: row.name };
  }

  setProject(memberId: string, projectId: string, name: string): void {
    this.db
      .prepare("INSERT INTO member_projects (member_id, project_id, name) VALUES (?, ?, ?) ON CONFLICT (member_id) DO UPDATE SET project_id = excluded.project_id, name = excluded.name")
      .run(memberId, projectId, name);
  }
}
