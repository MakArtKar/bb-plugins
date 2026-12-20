// Runs the data sources cards read: a read-only SQLite query, a shell command
// the user approved, or a value something pushed. Queries run in a child
// process, so a slow one is killed instead of blocking bb.
import { execFile } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import type { Source, SourceResult } from "./contract";

const MAX_OUTPUT = 4 * 1024 * 1024;
export const MAX_ROWS = 1000;

const SQL_RUNNER = `
const { DatabaseSync } = require("node:sqlite");
const { db, query, props, write } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const d = new DatabaseSync(db, { readOnly: !write });
d.exec("PRAGMA busy_timeout = 3000");
const rows = [];
if (write) d.exec(query);
else {
  const used = new Set([...query.matchAll(/[:$@]([A-Za-z_]\\w*)/g)].map((m) => m[1]));
  const args = Object.fromEntries(Object.entries(props).filter(([k]) => used.has(k)));
  for (const row of d.prepare(query).iterate(args)) { rows.push(row); if (rows.length >= ${MAX_ROWS}) break; }
}
d.close();
process.stdout.write(JSON.stringify(rows));
`;

function run(file: string, args: string[], options: { stdin?: string; timeout: number; cwd?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: options.timeout, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT, cwd: options.cwd, env: options.env },
      (error, stdout, stderr) => {
        if (error === null) return resolve(stdout);
        if (error.killed) return reject(new Error(`stopped: over ${options.timeout / 1000} s or ${MAX_OUTPUT / 1024 / 1024} MB of output`));
        const lines = stderr.trim().split("\n");
        reject(new Error((lines.find((line) => /Error: /.test(line)) ?? lines.slice(-3).join("\n")) || error.message));
      },
    );
    child.stdin?.on("error", () => {}); // the child may exit before reading it
    child.stdin?.end(options.stdin ?? "");
  });
}

/** A bare name is a database in the plugin's own folder; anything else must be an absolute path. */
export function databasePath(dir: string, db: string): string {
  if (path.isAbsolute(db)) return db;
  if (!/^[\w-]+(\.\w+)?$/.test(db)) throw new Error("db must be a name such as metrics, or an absolute path");
  mkdirSync(path.join(dir, "db"), { recursive: true });
  return path.join(dir, "db", path.extname(db) === "" ? `${db}.db` : db);
}

export async function runSql(dir: string, db: string, query: string, props: Record<string, string>, write: boolean): Promise<unknown> {
  const stdin = JSON.stringify({ db: databasePath(dir, db), query, props, write });
  return JSON.parse(await run(process.execPath, ["--no-warnings", "-e", SQL_RUNNER], { stdin, timeout: 10_000 }));
}

/** Changes whenever the database file or its write-ahead log does. */
export function databaseStamp(dir: string, db: string): string {
  const file = databasePath(dir, db);
  return [file, `${file}-wal`].map((f) => { const s = statSync(f, { throwIfNoEntry: false }); return s ? `${s.mtimeMs}:${s.size}` : "-"; }).join("|");
}

export async function runSource(dir: string, source: Exclude<Source, { kind: "push" }>, props: Record<string, string>): Promise<SourceResult> {
  try {
    if (source.kind === "sql") return { status: "ok", data: (await runSql(dir, source.db, source.query, props, false)) as never };
    const env = { ...process.env, ...Object.fromEntries(Object.entries(props).map(([k, v]) => [`PROP_${k}`, v])) };
    const text = await run("bash", ["-c", source.command], { timeout: 60_000, cwd: dir, env });
    try {
      return { status: "ok", data: JSON.parse(text) };
    } catch {
      return { status: "ok", data: text };
    }
  } catch (cause) {
    return { status: "error", error: cause instanceof Error ? cause.message : String(cause) };
  }
}
