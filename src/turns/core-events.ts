// The only place that uses an internal bb API: it adds a teammate's turn to one
// of my threads through the route the host daemon reports events to
// (POST /internal/session/events). bb has no public call for that.
//
// The route may change with any bb release, so writing is on only for releases
// it was checked with. On another release teammates can still read.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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

export class CoreEvents {
  private readonly dataDir: string;
  private readonly baseUrl: () => string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { dataDir: string; baseUrl: () => string; fetchImpl?: typeof fetch }) {
    this.dataDir = options.dataDir;
    this.baseUrl = options.baseUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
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

  private sessionId(hostId: string): string {
    const db = new DatabaseSync(join(this.dataDir, "bb.db"), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT id FROM host_daemon_sessions WHERE status = 'active' AND host_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(hostId) as { id?: unknown } | undefined;
      if (typeof row?.id !== "string") throw new CoreEventsError("bb's machine is not connected");
      return row.id;
    } finally {
      db.close();
    }
  }

  async append(threadId: string, events: readonly CoreEvent[]): Promise<void> {
    if (events.length === 0) return;
    const { hostId, hostKey } = await this.auth();
    const response = await this.fetchImpl(`${this.baseUrl()}/internal/session/events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${hostKey}` },
      body: JSON.stringify({ sessionId: this.sessionId(hostId), eventGroups: [{ threadId, events }] }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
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
