import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

/** bb's threads, as far as the plugin uses them. */
const threads = new Map<string, any>();
const calls: [string, any][] = [];
const fakeThreads = {
  spawn: async (args: any) => { const t = makeThreadResponse({ id: `thr_${threads.size + 1}`, status: "idle" } as any); threads.set(t.id, t); calls.push(["spawn", args]); return t; },
  get: async ({ threadId }: any) => ({ ...threads.get(threadId), queuedMessageCount: threads.get(threadId).queued ?? 0, activeBackgroundAgentCount: 0 }),
  list: async ({ threadIds }: any) => [...threads.values()].filter((t) => threadIds.includes(t.id)),
  archive: async ({ threadId }: any) => { threads.get(threadId).archivedAt = 1; calls.push(["archive", threadId]); },
  stop: async ({ threadId }: any) => { calls.push(["stop", threadId]); },
};
const { bb, harness } = createFakePluginHost({ pluginId: "boards", agentSkillIds: ["boards"], sdk: { threads: fakeThreads, plugins: { callRpc: async (args: any) => ({ forwarded: args.method, to: args.pluginId }) } } } as any);
const rpc = (method: string, input: unknown = null): Promise<any> => harness.behavior.callRpc(method, input as any);
const cli = async (...argv: string[]) => {
  const result = await harness.behavior.runCli(argv);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout);
  const text = (result.stdout ?? "").trim();
  try { return JSON.parse(text); } catch { return text; }
};
before(() => plugin(bb));
after(() => harness.lifecycle.dispose());
const el = (id: string, version: number, versionNonce: number, extra = {}) => ({ id, type: "rectangle", x: 0, y: 0, width: 100, height: 50, isDeleted: false, version, versionNonce, ...extra });

test("the newer version of an element wins, and readers get only what changed", async () => {
  const { id } = await rpc("board_create", { name: "Sync" });
  await rpc("board_save", { id, client: "a", elements: [el("r", 2, 10)], files: [{ id: "f", dataURL: "x" }] });
  const { seq } = await rpc("board_get", { id, since: 0 });
  await rpc("board_save", { id, client: "b", elements: [el("r", 1, 1, { x: 999 }), el("s", 1, 1)], files: [] });
  const next = await rpc("board_get", { id, since: seq });
  assert.deepEqual(next.elements.map((e: any) => e.id), ["s"]);
  assert.equal((await rpc("board_get", { id, since: 0 })).elements.find((e: any) => e.id === "r").x, 0);
  await rpc("board_save", { id, client: "b", elements: [el("r", 2, 5, { x: 7 })], files: [] });
  assert.equal((await rpc("board_get", { id, since: 0 })).elements.find((e: any) => e.id === "r").x, 7);
});

test("agents add, change, read and remove cards from the CLI", async () => {
  const { id } = await cli("create", "Agent");
  const first = await cli("add", "Agent", "--chat", "thr_1");
  const second = await cli("add", id, "--url", "https://example.com/a");
  let items = await cli("read", "Agent");
  assert.deepEqual(items.map((e: any) => [e.id, e.x, e.card.kind]), [[first.id, 0, "chat"], [second.id, 500, "url"]]);
  await cli("update", id, first.id, "--json", '{"x":-50,"card":{"kind":"chat","threadId":"thr_2"}}');
  await cli("remove", id, second.id);
  items = await cli("read", id);
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].x, items[0].card.threadId], [-50, "thr_2"]);
  await assert.rejects(cli("add", id, "--url", "javascript:alert(1)"));
  await assert.rejects(cli("add", id, "--type", "missing"), /no card type/);
});

test("a new card gets the top layer, so every window stacks it the same way", async () => {
  const { id } = await cli("create", "Layers");
  await cli("add", id, "--html", "1");
  await rpc("board_save", { id, client: "a", elements: [el("r", 1, 1, { index: "a5" })], files: [] });
  await cli("add", id, "--html", "2");
  const [first, , second] = (await rpc("board_get", { id, since: 0 })).elements.map((e: any) => e.index);
  assert.ok(first < "a5" && second > "a5", `${first} < a5 < ${second}`);
});

test("drawn skeletons wait for a page and are handed out once", async () => {
  const { id } = await cli("create", "Drafts");
  await cli("draw", id, "--json", '[{"type":"rectangle","x":0,"y":0}]');
  assert.equal((await rpc("board_get", { id, since: 0 })).drafts, true);
  assert.equal((await rpc("drafts_take", { id })).skeletons.length, 1);
  assert.equal((await rpc("drafts_take", { id })).skeletons.length, 0);
});

test("an SQL source reads with card fields as parameters and cannot write", async () => {
  await cli("sql", "shop", "CREATE TABLE sales (city TEXT, total INT); INSERT INTO sales VALUES ('Omsk', 5), ('Perm', 9)");
  await cli("source", "set", "sales", "--db", "shop", "--query", "SELECT total FROM sales WHERE city = :city");
  assert.deepEqual(await rpc("source_data", { source: "sales", props: { city: "Perm", other: "x" } }), { status: "ok", data: [{ total: 9 }] });
  await cli("source", "set", "evil", "--db", "shop", "--query", "DELETE FROM sales");
  assert.match((await rpc("source_data", { source: "evil", props: {} })).error, /readonly/);
  assert.equal((await cli("sql", "shop", "SELECT * FROM sales")).length, 2);
});

test("a slow query is stopped", { timeout: 20_000 }, async () => {
  await cli("source", "set", "slow", "--db", "shop", "--query", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n) SELECT max(i) FROM n");
  assert.match((await rpc("source_data", { source: "slow", props: {} })).error, /stopped/);
});

test("a command runs only after the user allowed exactly that command", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "boards-")), "note.md");
  writeFileSync(file, "# Привет");
  await cli("source", "set", "note", "--command", 'cat "$PROP_path"');
  const ask = await rpc("source_data", { source: "note", props: { path: file } });
  assert.equal(ask.status, "approve");
  await rpc("source_approve", { source: "note", hash: ask.hash });
  assert.deepEqual(await rpc("source_data", { source: "note", props: { path: file } }), { status: "ok", data: "# Привет" });
  await cli("source", "set", "note", "--command", "id");
  assert.equal((await rpc("source_data", { source: "note", props: {} })).status, "approve");
  await assert.rejects(rpc("source_approve", { source: "note", hash: ask.hash }));
});

test("pushed data, types and GenUI forwarding", async () => {
  await cli("source", "set", "build", "--push");
  await cli("push", "build", "--json", '{"ok":true}');
  assert.deepEqual((await rpc("source_data", { source: "build", props: {} })).data, { ok: true });
  await cli("type", "set", "build", "--title", "Сборка", "--html", "<p></p>", "--source", "build", "--fields", '[{"name":"env","label":"Env"}]');
  assert.deepEqual((await rpc("types_list")).types[0].fields, [{ name: "env", label: "Env", default: "" }]);
  assert.deepEqual(await rpc("load_data", { threadId: "t", path: "a.json" }), { forwarded: "load_data", to: "genui" });
});

test("a prompt starts a hidden thread that knows its board, and the board keeps and archives it", async () => {
  const { id } = await cli("create", "Prompts");
  const request = { projectId: "proj_personal", providerId: "p", model: "m", input: [{ type: "text", text: "погода" }], visibility: "visible" };
  const first = await rpc("prompt_start", { board: id, request, x: 10, y: -20 });
  const second = await rpc("prompt_start", { board: id, request, x: 0, y: 0 });
  const spawned = calls.find(([name]) => name === "spawn")![1];
  assert.deepEqual([spawned.visibility, spawned.model, spawned.pluginMetadata], ["hidden", "m", { board: id, x: 10, y: -20 }]);
  const configured = await harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ pluginMetadata: spawned.pluginMetadata }));
  assert.match(JSON.stringify(configured), new RegExp(`${id}.*x=10, y=-20`));
  const plain = await harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
  assert.doesNotMatch(JSON.stringify(plain), /middle of their view/);

  await harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(first.id), lastAssistantText: "готово" });
  threads.get(second.id).queued = 1;
  await harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(second.id), lastAssistantText: "" });
  assert.deepEqual(calls.filter(([name]) => name === "stop"), [["stop", first.id]], "a thread with a queued message keeps running");

  threads.get(first.id).archivedAt = 5;
  threads.get(second.id).hasPendingInteraction = true;
  assert.deepEqual(await rpc("prompts_list", { board: id }), { threads: [{ id: second.id, archived: false, state: "waiting" }, { id: first.id, archived: true, state: "idle" }] });
  await rpc("board_delete", { id });
  assert.ok(calls.some(([name, thread]) => name === "archive" && thread === second.id));
});
