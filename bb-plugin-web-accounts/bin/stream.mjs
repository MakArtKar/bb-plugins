// Streams the tabs a thread's agents opened to the thread's side panel, and the user's input back.
// One JSON message per line. Out: tabs, frame, copied, list. In: view, select, ack, mouse, wheel, type, press, paste, copy, choose.
import fs from "node:fs";

const SELECTION = `(() => { const e = document.activeElement;
  return e && typeof e.selectionStart === "number" && e.type !== "password" ? e.value.slice(e.selectionStart, e.selectionEnd) : String(getSelection()); })()`;

// Chrome draws the options of a <select> in a window of its own, which the picture does not show and which takes
// the keyboard. So a click on one is answered with its options, and the panel shows them.
const LIST_AT = (x, y) => `(() => {
  let root = document, x = ${Number(x)}, y = ${Number(y)}, left = 0, top = 0, found = null;
  for (;;) {
    found = root.elementFromPoint(x, y);
    if (found?.shadowRoot && found.shadowRoot !== root && found.shadowRoot.elementFromPoint(x, y)) { root = found.shadowRoot; continue; }
    if (found?.tagName !== "IFRAME" || !found.contentDocument) break;
    const box = found.getBoundingClientRect(), dx = box.left + found.clientLeft, dy = box.top + found.clientTop;
    x -= dx; y -= dy; left += dx; top += dy; root = found.contentDocument;
  }
  if (found?.tagName !== "SELECT" || found.multiple || found.size > 1 || found.disabled) return null;
  const box = found.getBoundingClientRect();
  return { found, box: { x: box.left + left, y: box.top + top, width: box.width, height: box.height }, selected: found.selectedIndex,
    options: [...found.options].map((option) => ({ label: option.label, group: option.parentElement?.tagName === "OPTGROUP" ? option.parentElement.label : null, disabled: option.disabled })) };
})()`;
const DESCRIBE = `function () { this.found.focus(); const { found, ...rest } = this; return rest; }`;
const CHOOSE = `function (index) { const e = this.found; if (e.selectedIndex === index) return; e.selectedIndex = index;
  for (const name of ["input", "change"]) e.dispatchEvent(new Event(name, { bubbles: true })); }`;

export async function streamTabs({ thread, input, liveStates, readState, writeState, connectTo, ownTabs, withLock, used, agentsDir }) {
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const links = new Map(); // profile -> connection
  let list = null; // the <select> whose options the panel shows: { session, objectId }
  let tabs = [], shown = null, chosen = null, width = 1200, lastTabs = "", currents = "";

  async function linkOf(profile) {
    let link = links.get(profile);
    if (link) return link;
    link = await connectTo(profile);
    links.set(profile, link);
    link.browser.on("disconnected", () => { links.delete(profile); refresh(); });
    const watch = (page) => { page.on("close", refresh); page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) refresh(); }); page.on("load", refresh); };
    link.context.pages().forEach(watch);
    link.context.on("page", (page) => { watch(page); refresh(); });
    return link;
  }

  async function update() {
    const found = [];
    for (const state of liveStates().filter((item) => item.thread === thread)) {
      const link = await linkOf(state.profile).catch(() => null);
      if (!link) continue;
      const mine = await ownTabs(link, state);
      // The user closed the window on the screen. The record stays marked, so the agent learns about it.
      if (!mine.length) { const now = readState(state); if (now && now.since === state.since) writeState({ ...now, closed: true }); continue; }
      found.push(...mine.map((tab) => ({ ...tab, link, profile: state.profile, agent: state.agent, current: tab.id === state.current })));
    }
    tabs = found;
    // Follow the agent when it moves to another tab; otherwise keep the tab the user picked.
    const now = tabs.filter((tab) => tab.current).map((tab) => tab.id).join();
    const moved = tabs.find((tab) => tab.current && !currents.split(",").includes(tab.id));
    if (moved) chosen = moved.id;
    currents = now;
    if (!tabs.some((tab) => tab.id === chosen)) chosen = (tabs.find((tab) => tab.current) ?? tabs.at(-1))?.id ?? null;
    const message = { type: "tabs", shown: chosen, tabs: tabs.map(({ id, title, url, profile, agent, current }) => ({ id, title, url, profile, agent, current })) };
    if (JSON.stringify(message) !== lastTabs) { lastTabs = JSON.stringify(message); send(message); }
    await cast();
    const tab = tabs.find((item) => item.id === shown?.id);
    if (tab) await fit(tab);
  }

  // A tab behind another one of its window keeps its old size when the window changes, so its page would look cut off.
  async function fit(tab) {
    if (shown.width === tab.width) return;
    shown.width = tab.width;
    const { cssLayoutViewport } = await shown.session.send("Page.getLayoutMetrics");
    // Under the lock, because another agent may be about to add a tab to the window in front.
    if (Math.abs(cssLayoutViewport.clientWidth - tab.width) > 30) await withLock(tab.profile, () => tab.page.bringToFront());
  }

  // On a slow connection the panel gets fewer frames, not older ones: with IN_FLIGHT on their way only the newest is kept.
  const IN_FLIGHT = 2;
  let sent = 0, newest = null;
  function show(frame) { if (sent < IN_FLIGHT) { sent++; send(frame); } else newest = frame; }
  function drawn() { sent = Math.max(0, sent - 1); if (newest) { const frame = newest; newest = null; show(frame); } }

  async function cast(restart = false) {
    if (shown?.id === chosen && !restart) return;
    const previous = shown, tab = tabs.find((item) => item.id === chosen);
    shown = newest = null;
    if (previous) await previous.session.detach().catch(() => {});
    if (!tab) return;
    const session = await tab.link.context.newCDPSession(tab.page);
    const now = { id: tab.id, page: tab.page, profile: tab.profile, agent: tab.agent, session };
    shown = now;
    session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      // Chrome drops frames while it waits for this answer, maybe the last one, so it never waits; the panel's pace is kept by show().
      session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      if (shown === now) show({ type: "frame", tab: now.id, width: metadata.deviceWidth, height: metadata.deviceHeight, data });
    });
    await session.send("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: width, maxHeight: 4000 });
  }

  const debug = (error) => { if (process.env.WEB_ACCOUNTS_DEBUG) process.stderr.write(`${error.stack}\n`); };
  // Tab changes go one at a time.
  let queue = Promise.resolve(), pending = false;
  const step = (work) => (queue = queue.then(work).catch(debug));
  function refresh() { if (pending) return; pending = true; setTimeout(() => { pending = false; step(update); }, 60); }

  // Input goes in order too, but the page answers each event at its own pace. Moves and scrolls that pile up
  // meanwhile are joined, so the page is never behind the user's hand.
  const inputs = [];
  let working = false, switching = Promise.resolve();
  async function enter(message) {
    const last = inputs.at(-1), move = (item) => item?.type === "mouse" && item.kind === "move";
    if (move(message) && move(last)) inputs[inputs.length - 1] = message;
    else if (message.type === "wheel" && last?.type === "wheel") Object.assign(last, message, { dx: last.dx + message.dx, dy: last.dy + message.dy });
    else inputs.push(message);
    if (working) return;
    working = true;
    await switching;
    while (inputs.length) await handle(inputs.shift()).catch(debug);
    working = false;
  }

  function receive(message) {
    if (message.type === "ack") drawn();
    else if (message.type === "view") {
      const next = Math.min(2880, Math.max(320, Math.round(message.width)));
      if (Math.abs(next - width) > 40) { width = next; step(() => cast(true)); }
    } else if (message.type === "select") {
      if (tabs.some((tab) => tab.id === message.tab)) switching = step(() => { chosen = message.tab; lastTabs = ""; return update(); });
    } else enter(message);
  }

  async function handle(message) {
    if (!shown) return;
    const { page, session } = shown;
    used(shown);
    const { x, y, modifiers = 0 } = message;
    if (message.type === "mouse" && message.kind === "down") {
      list = null;
      const { result } = await session.send("Runtime.evaluate", { expression: LIST_AT(x, y) });
      if (result.objectId) {
        list = { session, objectId: result.objectId };
        const described = await session.send("Runtime.callFunctionOn", { objectId: result.objectId, functionDeclaration: DESCRIBE, returnByValue: true });
        send({ type: "list", ...described.result.value });
        return;
      }
    }
    if (message.type === "mouse" && message.kind === "up" && list) return;
    if (message.type === "choose") {
      if (list?.session === session) await session.send("Runtime.callFunctionOn", { objectId: list.objectId, functionDeclaration: CHOOSE, arguments: [{ value: message.index }] });
    } else if (message.type === "mouse") {
      const type = { move: "mouseMoved", down: "mousePressed", up: "mouseReleased" }[message.kind];
      await session.send("Input.dispatchMouseEvent", { type, x, y, modifiers, button: message.button, buttons: message.buttons, clickCount: message.clicks });
    } else if (message.type === "wheel") await session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, modifiers, deltaX: message.dx, deltaY: message.dy });
    else if (message.type === "type") await page.keyboard.type(message.text);
    else if (message.type === "press") await page.keyboard.press(message.keys);
    else if (message.type === "paste") await page.keyboard.insertText(message.text);
    else if (message.type === "copy") {
      const { result } = await session.send("Runtime.evaluate", { expression: SELECTION, returnByValue: true });
      if (result.value) { send({ type: "copied", text: result.value }); if (message.cut) await page.keyboard.press("Delete"); }
    }
  }

  const watcher = fs.watch(agentsDir, refresh);
  setInterval(refresh, 1000); // a page may change its title without any event
  input.on("line", (line) => { let message; try { message = JSON.parse(line); } catch { return; } receive(message); });
  step(update);
  await new Promise((resolve) => input.on("close", resolve));
  watcher.close();
  process.exit(0);
}
