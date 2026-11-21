// Runs and their cached chart history, one row each in the plugin's SQLite
// database. Version 0.1.0 kept every run in the single KV value `runs`; once
// that value passed the 256 KB KV limit every save failed. Rows have no such
// limit, and no stored value grows with the number of runs.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { boundRun, historySchema, runSchema, TERMINAL, type History, type Run } from "./model";

type Storage = BbPluginApi["storage"];

export type Store = {
  loadRuns(): Run[];
  /** Write the runs that changed since the last call and delete the rows of runs no longer listed. */
  saveRuns(runs: Run[]): void;
  history(id: string): History | null;
  setHistory(id: string, history: History): void;
  deleteHistory(id: string): void;
};

/** KV key of the 0.1.0 run list, and where entries that no longer parse are kept. */
const LEGACY_RUNS = "runs";
const LEGACY_REJECTED = "runs.rejected";
const LEGACY_HISTORY = "history:";

export async function openStore(storage: Storage, log: (message: string) => void): Promise<Store> {
  const db = storage.database();
  storage.migrate(db, [
    `CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
    `CREATE TABLE history (run_id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  ]);
  const insertRun = db.prepare(`INSERT OR IGNORE INTO runs (id, data) VALUES (?, ?)`);
  const upsertRun = db.prepare(`INSERT INTO runs (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`);
  const deleteRun = db.prepare(`DELETE FROM runs WHERE id = ?`);
  const insertHistory = db.prepare(`INSERT OR IGNORE INTO history (run_id, data) VALUES (?, ?)`);
  const upsertHistory = db.prepare(
    `INSERT INTO history (run_id, data) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET data = excluded.data`,
  );
  const deleteHistory = db.prepare(`DELETE FROM history WHERE run_id = ?`);

  // --- one-time migration from the KV store ---------------------------------
  // Rows are written before the KV values are deleted, and never overwrite a
  // row that exists, so an interrupted migration is safe to repeat.
  const legacy = await storage.kv.get<unknown>(LEGACY_RUNS);
  if (legacy !== undefined) {
    const entries = Array.isArray(legacy) ? legacy : [];
    const rejected: unknown[] = [];
    let moved = 0;
    db.transaction(() => {
      for (const raw of entries) {
        const parsed = runSchema.safeParse(raw);
        if (!parsed.success) {
          rejected.push(raw);
          continue;
        }
        // The last successful save may be days old (see `stale` in the model).
        parsed.data.stale = !TERMINAL.has(parsed.data.status);
        moved += insertRun.run(parsed.data.id, JSON.stringify(boundRun(parsed.data))).changes;
      }
    })();
    // Nothing is dropped silently: what does not parse stays readable in KV.
    if (rejected.length > 0) await storage.kv.set(LEGACY_REJECTED, rejected);
    await storage.kv.delete(LEGACY_RUNS);
    log(
      `moved ${moved} of ${entries.length} runs from the KV store to the database` +
        (rejected.length > 0 ? `; ${rejected.length} unreadable entries kept in KV "${LEGACY_REJECTED}"` : ""),
    );
  }
  for (const key of await storage.kv.list(LEGACY_HISTORY)) {
    const parsed = historySchema.safeParse(await storage.kv.get<unknown>(key));
    // Chart history is a cache of wandb data: an unreadable entry is fetched again.
    if (parsed.success) insertHistory.run(key.slice(LEGACY_HISTORY.length), JSON.stringify(parsed.data));
    await storage.kv.delete(key);
  }

  /** The JSON last written per run, so a save writes only what changed. */
  const written = new Map<string, string>();

  return {
    loadRuns() {
      const runs: Run[] = [];
      let unreadable = 0;
      written.clear();
      for (const row of db.prepare(`SELECT id, data FROM runs`).all() as Array<{ id: string; data: string }>) {
        let parsed: ReturnType<typeof runSchema.safeParse> | null = null;
        try {
          parsed = runSchema.safeParse(JSON.parse(row.data));
        } catch {
          // Counted below.
        }
        if (!parsed?.success) {
          unreadable += 1;
          continue;
        }
        runs.push(parsed.data);
        written.set(row.id, row.data);
      }
      // Such a row is not in `written`, so no save deletes it.
      if (unreadable > 0) log(`${unreadable} stored runs could not be read; their rows stay in the database`);
      return runs;
    },
    saveRuns(runs) {
      const changed = runs.map((run) => [run.id, JSON.stringify(boundRun(run))] as const).filter(([id, data]) => written.get(id) !== data);
      const keep = new Set(runs.map((run) => run.id));
      const removed = [...written.keys()].filter((id) => !keep.has(id));
      db.transaction(() => {
        for (const [id, data] of changed) upsertRun.run(id, data);
        for (const id of removed) deleteRun.run(id);
      })();
      for (const [id, data] of changed) written.set(id, data);
      for (const id of removed) written.delete(id);
    },
    history(id) {
      const row = db.prepare(`SELECT data FROM history WHERE run_id = ?`).get(id) as { data: string } | undefined;
      if (!row) return null;
      try {
        const parsed = historySchema.safeParse(JSON.parse(row.data));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    setHistory(id, history) {
      upsertHistory.run(id, JSON.stringify(history));
    },
    deleteHistory(id) {
      deleteHistory.run(id);
    },
  };
}
