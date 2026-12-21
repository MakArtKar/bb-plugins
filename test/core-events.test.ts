import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { CoreEvents, versionBlocked, type CoreEvent } from "../src/turns/core-events.ts";

const EVENT: CoreEvent = { type: "turn/started", threadId: "thr_1", scope: { kind: "turn", turnId: "t" } };

function setup(answers: Array<{ status: number; body?: unknown }> = []) {
  const dataDir = mkdtempSync(join(tmpdir(), "core-"));
  writeFileSync(join(dataDir, "auth.json"), JSON.stringify({ hostId: "host_1", hostKey: "secret" }));
  const db = new Database(join(dataDir, "bb.db"));
  db.exec("CREATE TABLE host_daemon_sessions (id TEXT PRIMARY KEY, host_id TEXT, status TEXT, updated_at INTEGER)");
  const session = (id: string, updatedAt: number, host = "host_1", status = "active"): unknown =>
    db.prepare("INSERT OR REPLACE INTO host_daemon_sessions VALUES (?, ?, ?, ?)").run(id, host, status, updatedAt);
  const sent: Array<{ sessionId: string; authorization: string }> = [];
  const core = new CoreEvents({
    dataDir,
    baseUrl: () => "http://bb",
    fetchImpl: (async (_url: string, init: RequestInit) => {
      const { sessionId } = JSON.parse(String(init.body)) as { sessionId: string };
      sent.push({ sessionId, authorization: (init.headers as Record<string, string>).authorization! });
      const { status, body = { rejectedEvents: [] } } = answers.shift() ?? { status: 200 };
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch,
  });
  return { core, session, sent };
}

describe("writing into bb", () => {
  it("is on only for bb releases it was checked with", () => {
    expect(versionBlocked("0.52.3")).toBeNull();
    expect(versionBlocked("0.53.0")).toContain("0.53");
  });

  it("waits until the machine was heard after the start: the session of before a restart looks alive", async () => {
    const { core, session } = setup();
    session("before", Date.now() - 1_000);
    session("elsewhere", Date.now() + 5_000, "host_2");
    session("closed", Date.now() + 5_000, "host_1", "closed");
    expect(await core.ready()).toBe(false);
    session("now", Date.now() + 5);
    expect(await core.ready()).toBe(true);
    core.disconnected();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await core.ready()).toBe(false);
  });

  it("follows the machine to its next session", async () => {
    const { core, session, sent } = setup([{ status: 200 }, { status: 401 }, { status: 200 }]);
    session("one", Date.now() + 5);
    await core.append("thr_1", [EVENT]);
    session("two", Date.now() + 50);
    await core.append("thr_1", [EVENT]);
    expect(sent.map((request) => request.sessionId)).toEqual(["one", "one", "two"]);
    expect(sent[0]!.authorization).toBe("Bearer secret");
  });

  it("does not take a refusal for success", async () => {
    const { core, session } = setup([{ status: 400, body: { message: "bad" } }, { status: 200, body: { rejectedEvents: [{ index: 0 }] } }, { status: 200, body: {} }]);
    session("one", Date.now() + 5);
    await expect(core.append("thr_1", [EVENT])).rejects.toThrow(/HTTP 400/u);
    await expect(core.append("thr_1", [EVENT])).rejects.toThrow(/refused 1/u);
    await expect(core.append("thr_1", [EVENT])).rejects.toThrow(/unknown format/u);
  });
});
