// The only place that uses an internal bb API: it adds a teammate's turn to one
// of my threads through the route the host daemon reports events to
// (POST /internal/session/events). bb has no public call for that.
//
// The route may change with any bb release, so writing is on only for releases
// it was checked with. On another release teammates can still read.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

/** bb releases (major.minor) this file was checked with. */
export const CHECKED_BB_VERSIONS: readonly string[] = ["0.52"];

export type CoreEvent = { type: string; threadId: string; scope: { kind: "thread" } | { kind: "turn"; turnId: string } } & Record<string, unknown>;

export function versionBlocked(version: string): string | null {
  const release = version.split(".").slice(0, 2).join(".");
  return CHECKED_BB_VERSIONS.includes(release) ? null : `not checked with bb ${release} yet`;
}

export class CoreEventsError extends Error {
  override readonly name = "CoreEventsError";
}

interface DaemonAuth {
  hostId: string;
  hostKey: string;
}

const READ_SESSION = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const row = db.prepare("SELECT id FROM host_daemon_sessions WHERE status = 'active' AND host_id = ? AND updated_at >= ? ORDER BY updated_at DESC LIMIT 1").get(process.argv[2], Number(process.argv[3]));
process.stdout.write(typeof row?.id === "string" ? row.id : "");
`;

/**
 * Reads bb's database in a process of its own. Never open bb.db inside the
 * server: a second SQLite library in one process drops the locks of the first
 * when it closes the file, and that crashes bb.
 */
async function readSessionId(database: string, hostId: string, since: number): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, ["--no-warnings", "-e", READ_SESSION, database, hostId, String(since)], {
    timeout: 10_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  if (stdout === "") throw new CoreEventsError("bb's machine is not connected");
  return stdout;
}

export class CoreEvents {
  private readonly dataDir: string;
  private readonly baseUrl: () => string;
  private readonly fetchImpl: typeof fetch;
  private readonly readSession: typeof readSessionId;
  private sessionId: string | null = null;
  /**
   * A session counts once the daemon has been heard after this moment (it
   * reports every few seconds). After a restart the old session still looks
   * alive for a while, and the daemon's return interrupts every running turn.
   */
  private since = Date.now();

  constructor(options: { dataDir: string; baseUrl: () => string; fetchImpl?: typeof fetch; readSession?: typeof readSessionId }) {
    this.dataDir = options.dataDir;
    this.baseUrl = options.baseUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.readSession = options.readSession ?? readSessionId;
  }

  /** The machine this server's own daemon runs on. Threads elsewhere need another daemon's key. */
  async hostId(): Promise<string | null> {
    return (await this.auth().catch(() => null))?.hostId ?? null;
  }

  private async auth(): Promise<DaemonAuth> {
    const parsed: unknown = JSON.parse(await readFile(join(this.dataDir, "auth.json"), "utf8"));
    const { hostId, hostKey } = parsed as Partial<DaemonAuth>;
    if (typeof hostId !== "string" || typeof hostKey !== "string") throw new CoreEventsError("bb's machine key was not found");
    return { hostId, hostKey };
  }

  /** The daemon went away: wait for its next session. */
  disconnected(): void {
    this.sessionId = null;
    this.since = Date.now();
  }

  /** Whether a turn can be written now. */
  async ready(): Promise<boolean> {
    try {
      await this.session((await this.auth()).hostId, false);
      return true;
    } catch {
      return false;
    }
  }

  /** The daemon's session with the server; it changes when the daemon reconnects. */
  private async session(hostId: string, fresh: boolean): Promise<string> {
    if (fresh || this.sessionId === null) this.sessionId = await this.readSession(join(this.dataDir, "bb.db"), hostId, this.since);
    return this.sessionId;
  }

  async append(threadId: string, events: readonly CoreEvent[]): Promise<void> {
    if (events.length === 0) return;
    const { hostId, hostKey } = await this.auth();
    const send = async (sessionId: string): Promise<{ response: Response; text: string }> => {
      const response = await this.fetchImpl(`${this.baseUrl()}/internal/session/events`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${hostKey}` },
        body: JSON.stringify({ sessionId, eventGroups: [{ threadId, events }] }),
        signal: AbortSignal.timeout(20_000),
      });
      return { response, text: await response.text() };
    };
    const known = await this.session(hostId, false);
    let { response, text } = await send(known);
    if (!response.ok && response.status !== 400) {
      const current = await this.session(hostId, true);
      if (current !== known) ({ response, text } = await send(current));
    }
    if (!response.ok) throw new CoreEventsError(`bb refused the turn: HTTP ${response.status} ${text.slice(0, 300)}`);
    let rejected: unknown;
    try {
      rejected = (JSON.parse(text) as { rejectedEvents?: unknown }).rejectedEvents;
    } catch {
      throw new CoreEventsError("bb answered in an unknown format");
    }
    if (!Array.isArray(rejected)) throw new CoreEventsError("bb answered in an unknown format");
    if (rejected.length > 0) throw new CoreEventsError(`bb refused ${rejected.length} records: ${JSON.stringify(rejected).slice(0, 300)}`);
  }
}
