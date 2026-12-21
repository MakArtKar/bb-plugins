// The plugin's SQLite database (bb.storage.database()).

export interface SqlDatabase {
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

/** Append-only: bb keys them by position. */
export const MIGRATIONS: readonly string[] = [
  // My threads.
  `CREATE TABLE deleted_threads (thread_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE desk_turns (thread_id TEXT PRIMARY KEY, key TEXT NOT NULL, json TEXT NOT NULL)`,
  `CREATE TABLE written_threads (thread_id TEXT PRIMARY KEY)`,
  // Copies of teammates' threads.
  `CREATE TABLE member_projects (member_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL)`,
  `CREATE TABLE mirrors (
     member_id TEXT NOT NULL,
     source_id TEXT NOT NULL,
     mirror_id TEXT,
     json TEXT NOT NULL,
     PRIMARY KEY (member_id, source_id)
   )`,
  `CREATE UNIQUE INDEX mirrors_by_thread ON mirrors (mirror_id) WHERE mirror_id IS NOT NULL`,
  `CREATE TABLE records (
     member_id TEXT NOT NULL,
     source_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     type TEXT NOT NULL,
     turn_id TEXT,
     data TEXT NOT NULL,
     PRIMARY KEY (member_id, source_id, seq)
   ) WITHOUT ROWID`,
  `CREATE INDEX records_by_type ON records (member_id, source_id, type, seq)`,
  // My messages in teammates' threads, and the hidden threads my agent answers them in.
  `CREATE TABLE outgoing (key TEXT PRIMARY KEY, mirror_id TEXT NOT NULL, state TEXT NOT NULL, json TEXT NOT NULL)`,
  `CREATE TABLE helpers (member_id TEXT NOT NULL, source_id TEXT NOT NULL, thread_id TEXT NOT NULL, told_seq INTEGER NOT NULL, PRIMARY KEY (member_id, source_id))`,
];
