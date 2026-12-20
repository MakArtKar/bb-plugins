// Drives the page in Chrome against a throwaway bb, never your own one:
//   node tests/e2e.mjs <origin> <threadId> <bb wrapper for that instance> [types|drawing|chat …]
// The thread's last reply must hold a ```ui block: Card "Калькулятор", a slider $n = 3 and the text "$" + n * 10.
// Every run makes its own boards, types, sources, database and file; the three parts run side by side.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

const [origin, thread, bb, ...only] = process.argv.slice(2);
const run = Date.now().toString(36) + process.pid.toString(36);
const dir = mkdtempSync(join(tmpdir(), "boards-e2e-"));
const cli = async (...args) => (await promisify(execFile)(bb, ["boards", ...args])).stdout;
const read = async (board) => JSON.parse(await cli("read", board));
const until = async (test, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await test(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${test}`); await new Promise((r) => setTimeout(r, 150)); } };
const errors = new Set(), external = new Set();
let failed = 0;
const check = async (name, work) => {
  try { const note = await work(); console.log(`ok   ${name}${typeof note === "string" ? ` (${note})` : ""}`); }
  catch (cause) { failed++; console.log(`FAIL ${name}: ${String(cause.message ?? cause).split("\n")[0]}`); }
};
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
const open = async (path) => {
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 950 }, locale: "ru-RU" })).newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.add(String(e).slice(0, 200)));
  page.on("request", (r) => { const u = new URL(r.url()); if (/^http/.test(u.protocol) && u.origin !== origin) external.add(u.host); });
  await page.goto(origin + path);
  return page;
};
const openBoard = async (id) => { const page = await open(`/plugins/boards/boards/${id}`); await page.locator("canvas.interactive").waitFor({ timeout: 20000 });
  const hide = page.getByRole("button", { name: "Hide right panel" }); // bb opens it the first time; it would narrow the board
  if (await hide.count()) { await hide.click(); await page.waitForTimeout(500); }
  return page; };
const card = (page, title) => page.locator("[data-board-card]", { has: page.locator("[data-board-card-header]", { hasText: title }) });
const header = async (page, title) => (await card(page, title).locator("[data-board-card-header]").boundingBox());
const create = async (name) => { const id = /brd_\w+/.exec(await cli("create", `${name} ${run}`))?.[0]; if (!id) throw new Error("no board id"); return id; };

async function customTypes() {
  const file = join(dir, "note.txt"), db = `e2e_${run}`, sales = `sales_${run}`, note = `note_${run}`;
  writeFileSync(file, "первая заметка");
  await cli("sql", db, "CREATE TABLE sales (city TEXT, total INTEGER)");
  await cli("sql", db, "INSERT INTO sales VALUES ('Пермь', 9), ('Омск', 5)");
  await cli("source", "set", sales, "--db", db, "--query", "SELECT city, total FROM sales");
  await cli("source", "set", note, "--command", `cat "$PROP_path" # ${run}`, "--every", "1");
  await cli("type", "set", sales, "--title", "Продажи", "--source", sales, "--html", '<p id="sum"></p><script>board.onData((rows) => { sum.textContent = "Всего: " + rows.reduce((s, r) => s + r.total, 0); });</script>');
  await cli("type", "set", note, "--title", "Заметка", "--source", note, "--fields", JSON.stringify([{ name: "path", label: "Путь", default: "" }]), "--html", '<pre id="x"></pre><script>board.onData((data) => { x.textContent = data; });</script>');
  const board = await create("Типы");
  await cli("add", board, "--type", sales, "--x", "0", "--y", "0");
  await cli("add", board, "--type", note, "--props", JSON.stringify({ path: file }), "--x", "0", "--y", "300");
  const page = await openBoard(board);
  const rows = card(page, "Продажи").frameLocator("iframe"), text = card(page, "Заметка").frameLocator("iframe");
  await check("SQL card shows rows", () => rows.locator("text=Всего: 14").waitFor());
  await check("SQL card follows a write", async () => { const t = Date.now(); await cli("sql", db, "INSERT INTO sales VALUES ('Томск', 6)"); await rows.locator("text=Всего: 20").waitFor(); return `${Date.now() - t} ms incl. CLI`; });
  await check("command asks first, then runs", async () => { if (await text.locator("text=первая заметка").count()) throw new Error("ran without approval"); await card(page, "Заметка").getByRole("button", { name: "Разрешить" }).click(); await text.locator("text=первая заметка").waitFor(); });
  await check("command card follows the file", async () => { writeFileSync(file, "вторая заметка"); await text.locator("text=вторая заметка").waitFor(); });
  await check("editing a type updates an open card", async () => { await cli("type", "set", sales, "--title", "Продажи", "--source", sales, "--html", '<b id="n"></b><script>board.onData((rows) => { n.textContent = "Городов: " + rows.length; });</script>'); await rows.locator("text=Городов: 3").waitFor(); });
  await page.screenshot({ path: join(dir, "types.png") });
}

async function drawing() {
  const board = await create("Рисунок");
  await cli("draw", board, "--json", JSON.stringify([{ type: "rectangle", id: "a", x: 0, y: 0, width: 200, height: 80, label: { text: "Рисунок" } }, { type: "arrow", x: 0, y: 120, width: 200, height: 0 }]));
  await cli("add", board, "--html", "<h1>привет</h1><script>document.body.append('js')</script>", "--x", "300", "--y", "0", "--width", "300", "--height", "200");
  const [a, b] = await Promise.all([openBoard(board), openBoard(board)]);
  await check("agent's drawing lands once with two windows open", async () => { await until(async () => (await read(board)).some((e) => e.text === "Рисунок")); await a.waitForTimeout(1000); const all = await read(board); const n = [all.filter((e) => e.text === "Рисунок").length, all.filter((e) => e.type === "arrow").length]; if (String(n) !== "1,1") throw new Error(`texts, arrows: ${n}`); });
  await check("HTML card runs its script", () => card(a, "HTML").frameLocator("iframe").locator("text=js").first().waitFor());
  await check("dragging a header moves the card in both windows", async () => {
    const [h, before] = [await header(a, "HTML"), await header(b, "HTML")], old = (await read(board)).find((e) => e.card);
    await a.mouse.move(h.x + 60, h.y + 14); await a.mouse.down(); await a.mouse.move(h.x + 100, h.y + 74, { steps: 10 }); await a.mouse.up();
    const now = await until(async () => { const e = (await read(board)).find((x) => x.card); return e.y !== old.y && e; });
    await until(async () => (await header(b, "HTML")).y > before.y + 40);
    return `${old.x},${old.y} -> ${Math.round(now.x)},${Math.round(now.y)}`;
  });
  await check("a shape drawn by hand is saved", async () => {
    const count = (await read(board)).length, c = await a.locator("canvas.interactive").boundingBox();
    await a.mouse.click(c.x + c.width - 60, c.y + c.height - 160); await a.keyboard.press("r");
    await a.mouse.move(c.x + c.width - 260, c.y + c.height - 260); await a.mouse.down(); await a.mouse.move(c.x + c.width - 160, c.y + c.height - 200, { steps: 5 }); await a.mouse.up();
    await until(async () => (await read(board)).length === count + 1);
  });
  await check("a card added in the dialog reaches the second window", async () => {
    await a.getByRole("button", { name: "+ Карточка" }).click(); await a.getByRole("button", { name: "HTML", exact: true }).click();
    await a.getByLabel("HTML страницы").fill("<h1>второй</h1>"); await a.getByRole("button", { name: "Добавить", exact: true }).click();
    await b.frameLocator("[data-board-card] >> nth=-1 >> iframe").locator("text=второй").waitFor(); // last in the page = top layer
  });
  await check("Delete removes the selected card everywhere", async () => {
    const h = await b.locator("[data-board-card-header]").last().boundingBox(); // the one on top
    await b.mouse.click(h.x + 60, h.y + 14); await b.keyboard.press("Delete");
    await until(async () => (await a.locator("[data-board-card]").count()) === 1 && (await read(board)).filter((e) => e.card).length === 1);
  });
  await check("the board survives a reload", async () => { const n = (await read(board)).length; await a.reload(); await a.locator("[data-board-card]").first().waitFor({ timeout: 20000 }); await a.waitForTimeout(1000); const m = (await read(board)).length; if (m !== n) throw new Error(`${n} -> ${m}`); });
  await check("no save problem is shown", async () => { for (const page of [a, b]) { const shown = await page.locator('.boards-canvas > [role="alert"]').allInnerTexts(); if (shown.length) throw new Error(shown.join()); } });
  await a.screenshot({ path: join(dir, "drawing.png") });
}

async function chatAndGenUi() {
  const board = await create("Чат");
  await cli("add", board, "--chat", thread, "--x", "0", "--y", "0");
  const [a, t] = await Promise.all([openBoard(board), open(`/threads/${thread}`)]);
  const chat = a.locator("[data-board-card]").first(), composer = chat.locator('[contenteditable="true"]').first();
  await check("GenUI renders inside the chat card", () => chat.locator("text=Калькулятор").first().waitFor());
  await check("typing in the chat card stays in the chat", async () => {
    const count = (await read(board)).length;
    await composer.click(); await a.keyboard.type("r тест 5");
    if (!(await composer.innerText()).includes("r тест 5")) throw new Error(`composer holds "${await composer.innerText()}"`);
    await a.keyboard.press("ControlOrMeta+a"); await a.keyboard.press("Backspace"); await a.waitForTimeout(800);
    if ((await read(board)).length !== count) throw new Error("keys reached the board");
  });
  await check("«На доску» saves the GenUI block", async () => {
    const reply = t.locator("text=Калькулятор").last(); await reply.waitFor({ timeout: 20000 }); await reply.hover();
    await t.getByRole("button", { name: "На доску" }).last().click(); await t.getByRole("dialog").getByRole("button", { name: `Чат ${run}` }).click();
    await until(async () => (await read(board)).some((e) => e.card?.kind === "genui"));
  });
  await check("saved GenUI is live on the board", async () => {
    const g = card(a, "Калькулятор"); await g.locator("text=$30").first().waitFor();
    await g.locator('[role="slider"], input[type="range"]').first().focus(); await a.keyboard.press("ArrowRight"); await g.locator("text=$40").first().waitFor();
  });
  await a.screenshot({ path: join(dir, "chat.png") }); await t.screenshot({ path: join(dir, "thread.png") });
}

const parts = await Promise.allSettled(Object.entries({ types: customTypes, drawing, chat: chatAndGenUi }).filter(([name]) => only.length === 0 || only.includes(name)).map(([, part]) => part()));
for (const part of parts) if (part.status === "rejected") { failed++; console.log(`FAIL part stopped: ${part.reason.message.split("\n")[0]}`); }
await browser.close();
console.log(`page errors: ${[...errors].join("; ") || "none"} | external hosts: ${[...external].join(", ") || "none"} | screenshots: ${dir}`);
process.exit(failed ? 1 : 0);
