#!/usr/bin/env node
// Persistent signed-in Chrome profiles for agents, on a virtual screen the user sees in bb (plugin web-accounts).
// Data lives in ~/.local/share/web-accounts (0700). The plugin links this file to ~/.local/bin/web-accounts.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire, enableCompileCache } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

process.umask(0o077);
process.stdout.on("error", () => process.exit(0)); // the reader, such as head, has seen enough
const ROOT = process.env.WEB_ACCOUNTS_HOME || path.join(os.homedir(), ".local/share/web-accounts");
// A new screen takes the first free display from here; WEB_ACCOUNTS_DISPLAY asks for one display only.
const FIRST_DISPLAY = 57;
// An agent's Playwright session ends after this long without commands; its tabs stay, and `open` returns them.
const IDLE_MS = 2 * 60 * 60 * 1000;
// Tabs nobody used for this long are closed, and Chrome with them.
const KEEP_MS = 12 * 60 * 60 * 1000;
// Each agent works in its own Playwright session attached to the profile's Chrome, in its own window.
// An agent is a bb thread; parallel helpers inside one thread set WEB_ACCOUNTS_AGENT to tell themselves apart.
const AGENT = (process.env.WEB_ACCOUNTS_AGENT || process.env.BB_THREAD_ID || "terminal").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
const sessionOf = (name, agent = AGENT) => `${name}--${agent}`;
// The session that launched Chrome closes it after KEEP_MS without commands; agents' commands touch it this often.
const KEEP_ALIVE_MS = 10 * 60 * 1000;
// Chrome draws at twice the pixels so it looks sharp on Retina screens; the bb page shows the screen at half size.
// Keep in sync with SCALE in the web-accounts plugin.
const SCALE = 2;
// The smallest screen agents' windows get, before SCALE. Keep in sync with MIN_SCREEN in the plugin.
const MIN_SCREEN = { width: 1280, height: 800 };
// A Mac-like look instead of Linux defaults: Inter for system fonts, thin overlay scrollbars.
const LOOK = [`--force-device-scale-factor=${SCALE}`, "--enable-features=OverlayScrollbar"];
const FONTS = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
${["sans-serif", "Sans", "system-ui", "-apple-system", "BlinkMacSystemFont", "Segoe UI"].map((family) =>
  `  <alias binding="strong"><family>${family}</family><prefer><family>Inter</family></prefer></alias>`).join("\n")}
  <match target="font">
    <edit name="antialias" mode="assign"><bool>true</bool></edit>
    <edit name="hintstyle" mode="assign"><const>hintslight</const></edit>
    <edit name="rgba" mode="assign"><const>none</const></edit>
  </match>
</fontconfig>
`;
const p = (...parts) => path.join(ROOT, ...parts);
const ACCOUNTS = p("accounts.json");
const SECRETS = p("secrets.env");
const XAUTH = p("screen/Xauthority");
const SOCKET = p("screen/vnc.sock"); // VNC on a 0600 Unix socket: no TCP port, no password
const PLAYWRIGHT = p("runtime/node_modules/.bin/playwright-cli");

// Commands that would replace the managed session or print session cookies into a transcript.
const BLOCKED = new Set(["open", "attach", "detach", "close", "close-all", "kill-all", "delete-data", "install",
  "install-browser", "show", "list", "state-save", "state-load", "cookie-list", "cookie-get", "cookie-clear"]);

class UserError extends Error {}
const fail = (message) => { throw new UserError(message); };

function init() {
  for (const dir of ["", "profiles", "work", "agents", "screen", "logs", ".playwright"]) fs.mkdirSync(p(dir), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(p("fonts.conf")) || fs.readFileSync(p("fonts.conf"), "utf8") !== FONTS) fs.writeFileSync(p("fonts.conf"), FONTS);
  if (!fs.existsSync(SECRETS)) fs.writeFileSync(SECRETS, "", { mode: 0o600 });
  if (!fs.existsSync(ACCOUNTS)) save({ profiles: {}, sites: {}, default: null });
  const data = load();
  // Data from before default profiles existed: the first profile becomes the default.
  if (!Object.hasOwn(data, "default")) save({ ...data, default: Object.keys(data.profiles)[0] ?? null });
}
const load = () => JSON.parse(fs.readFileSync(ACCOUNTS, "utf8"));
function save(data) {
  const temp = `${ACCOUNTS}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temp, ACCOUNTS);
}

function parse(argv) {
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/s.exec(argv[i]);
    if (!match) rest.push(argv[i]);
    else if (match[2] !== undefined) flags[match[1]] = match[2];
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[match[1]] = argv[++i];
    else flags[match[1]] = true;
  }
  return { flags, rest };
}

function profileDir(name, data = load()) {
  if (!name) fail("Name a profile. See: web-accounts list");
  if (!data.profiles[name]) fail(`No profile "${name}". Known: ${Object.keys(data.profiles).join(", ") || "none"}`);
  return p("profiles", name);
}

/** Whether a live process serves this Unix socket: a killed one leaves the file behind. */
const listens = (socket) => fs.readFileSync("/proc/net/unix", "utf8").split("\n").some((line) => line.endsWith(` ${socket}`));
const cmdline = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { return ""; } };

// Chrome records its main process in the profile's SingletonLock link as "<host>-<pid>".
function chromeOf(dir) {
  let pid;
  try { pid = Number(fs.readlinkSync(path.join(dir, "SingletonLock")).split("-").pop()); } catch { return null; }
  const line = cmdline(pid);
  if (!line.includes(`--user-data-dir=${dir}`)) return null;
  return { pid, mode: line.includes("--remote-debugging-pipe") ? "agent" : "login" };
}

const readPid = (name) => { try { return Number(fs.readFileSync(p("screen", `${name}.pid`), "utf8")); } catch { return 0; } };
const vncPid = () => { const pid = readPid("xvnc"); return pid && cmdline(pid).includes("Xtigervnc") ? pid : 0; };
const wmPid = () => { const pid = readPid("openbox"); return pid && cmdline(pid).includes("openbox") ? pid : 0; };
/** The running screen's display, such as ":57", on whichever number it started. */
const display = () => /\0(:\d+)\0/.exec(cmdline(vncPid()))?.[1] ?? "";
const displayEnv = () => ({ ...process.env, DISPLAY: display(), XAUTHORITY: XAUTH, FONTCONFIG_FILE: p("fonts.conf") });

function background(command, args, log, env = process.env) {
  const out = fs.openSync(p("logs", log), "a", 0o600);
  const child = spawn(command, args, { detached: true, stdio: ["ignore", out, out], env, cwd: ROOT });
  child.on("error", () => {});
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

async function until(check, ms, message) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const value = await check(); if (value) return value; }
  fail(message);
}

const xSocket = (num) => `/tmp/.X11-unix/X${num}`;
/** A killed X server, as after a bb restart, leaves its lock and socket in /tmp. Xtigervnc replaces them when they are ours. */
function displayTaken(num) {
  const lock = `/tmp/.X${num}-lock`;
  if (listens(xSocket(num))) return true;
  if ([xSocket(num), lock].some((file) => ![undefined, process.getuid()].includes(fs.lstatSync(file, { throwIfNoEntry: false })?.uid))) return true;
  try { return fs.existsSync(`/proc/${Number(fs.readFileSync(lock, "utf8"))}`); } catch { return false; }
}

function freeDisplay() {
  const wanted = Number(process.env.WEB_ACCOUNTS_DISPLAY) || null;
  const num = (wanted ? [wanted] : Array.from({ length: 20 }, (_, i) => FIRST_DISPLAY + i)).find((each) => !displayTaken(each));
  return num ?? fail(wanted ? `Display :${wanted} is already used by another program; unset WEB_ACCOUNTS_DISPLAY` : `No free display from :${FIRST_DISPLAY} on; set WEB_ACCOUNTS_DISPLAY`);
}

async function startDisplay() {
  // Two agents at once, as after a bb restart, would start two screens.
  if (!vncPid() || !wmPid()) await withLock("the screen", launchDisplay, p("screen/start.lock"));
  growScreen();
}

async function launchDisplay() {
  if (!vncPid()) {
    const num = freeDisplay();
    fs.rmSync(XAUTH, { force: true });
    fs.rmSync(SOCKET, { force: true });
    const cookie = spawnSync("xauth", ["-f", XAUTH, "add", `:${num}`, "MIT-MAGIC-COOKIE-1", randomBytes(16).toString("hex")]);
    if (cookie.status !== 0) fail("xauth failed; is xauth installed?");
    const pid = background("Xtigervnc", [`:${num}`, "-rfbport=-1", `-rfbunixpath=${SOCKET}`, "-rfbunixmode=384",
      "-SecurityTypes=None", "-auth", XAUTH, "-nolisten", "tcp", "-geometry", `${1440 * SCALE}x${900 * SCALE}`, "-depth", "24",
      "-AlwaysShared=1", "-SendPrimary=0", "-SetPrimary=0", "-desktop=web-accounts"], "xvnc.log");
    fs.writeFileSync(p("screen/xvnc.pid"), String(pid));
    await until(() => vncPid() && fs.existsSync(SOCKET) && listens(xSocket(num)), 10_000, `The screen did not start; see ${p("logs/xvnc.log")}`);
  }
  if (!wmPid()) fs.writeFileSync(p("screen/openbox.pid"), String(background("openbox", [], "openbox.log", displayEnv())));
}

/** The Аккаунты page fits the screen to its panel. Sites cut their content off in a window narrower than MIN_SCREEN. */
function growScreen() {
  const xrandr = (...args) => spawnSync("xrandr", args, { env: displayEnv(), encoding: "utf8" }).stdout ?? "";
  const state = xrandr(), size = /current (\d+) x (\d+)/.exec(state), output = /^(\S+) connected/m.exec(state)?.[1];
  if (!size || !output || (Number(size[1]) >= MIN_SCREEN.width * SCALE && Number(size[2]) >= MIN_SCREEN.height * SCALE)) return;
  const [w, h] = [MIN_SCREEN.width * SCALE, MIN_SCREEN.height * SCALE].map(String), mode = `${w}x${h}`;
  xrandr("--newmode", mode, "0", w, "0", "0", w, h, "0", "0", h);
  xrandr("--addmode", output, mode);
  xrandr("--output", output, "--mode", mode);
}

const WHERE = "The user sees it in bb: sidebar → Аккаунты (/plugins/web-accounts/accounts).";

/** Runs Playwright CLI in a session of the profile (by default the one that launched Chrome). */
function pw(name, args, { session = name } = {}) {
  const cwd = p("work", name);
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const env = { ...displayEnv(), PLAYWRIGHT_MCP_SECRETS_FILE: SECRETS };
  const result = spawnSync(PLAYWRIGHT, [`-s=${session}`, ...args], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) fail(`Playwright CLI did not run: ${result.error.message}`);
  const absolute = (text) => text.replaceAll("](.playwright-cli/", `](${cwd}/.playwright-cli/`);
  return { status: result.status ?? 1, stdout: absolute(result.stdout), stderr: absolute(result.stderr) };
}
const show = (result) => { process.stdout.write(result.stdout); process.stderr.write(result.stderr); return result.status; };
/** Prints the output only when the command fails. */
const quiet = (result) => (result.status === 0 ? 0 : show(result));

/** Agent sessions attached to the profile's Chrome. */
function attachedTo(name, browsers = sessionsList()) {
  return browsers.filter((entry) => entry.attached && entry.status === "open" && entry.name.startsWith(`${name}--`)).map((entry) => entry.name);
}
/** Sessions of agents with tabs in the profile, also those that left their tabs open and went idle. */
function agentsIn(name, attached = attachedTo(name)) {
  return [...new Set([...attached, ...liveStates().filter((state) => state.profile === name).map((state) => sessionOf(name, state.agent))])];
}
function sessionsList() {
  const result = spawnSync(PLAYWRIGHT, ["list", "--json"], { cwd: ROOT, env: displayEnv(), encoding: "utf8" });
  try { return JSON.parse(result.stdout).browsers ?? []; } catch { return []; }
}

// Each agent has its own Chrome window. The file agents/<session>.json records it:
// { profile, agent, thread, chrome (pid), window, tabs (target ids seen), current, previous, since, closed? }
const stateFile = (session) => p("agents", `${session}.json`);
function readState(session) { try { return JSON.parse(fs.readFileSync(stateFile(session), "utf8")); } catch { return null; } }
function writeState(state) {
  const file = stateFile(sessionOf(state.profile, state.agent)), temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temp, file);
}
const dropState = (session) => fs.rmSync(stateFile(session), { force: true });
/** Windows of agents in running browsers; records of closed browsers are removed. */
function liveStates() {
  const pids = {};
  return fs.readdirSync(p("agents")).filter((file) => file.endsWith(".json")).flatMap((file) => {
    const session = file.slice(0, -5), state = readState(session);
    if (!state) return [];
    pids[state.profile] ??= chromeOf(p("profiles", state.profile))?.pid ?? 0;
    if (pids[state.profile] !== state.chrome) { dropState(session); return []; }
    return state.closed ? [] : [state];
  }).sort((a, b) => a.since - b.since);
}

/**
 * A direct connection to the profile's Chrome, next to the agents' sessions. Playwright CLI has no idea
 * whose tab is whose, and when a session's tab closes it moves on to any other tab, even another agent's.
 */
async function connectTo(name) {
  const registry = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ms-playwright", "b");
  // A closed Chrome leaves its entry behind, and a killed one its socket too.
  const find = () => fs.readdirSync(registry).flatMap((file) => { try { return [JSON.parse(fs.readFileSync(path.join(registry, file), "utf8"))]; } catch { return []; } })
    .find((item) => item.title === name && item.workspaceDir === ROOT && listens(item.endpoint));
  const entry = await until(find, 5_000, `Chrome for "${name}" is not reachable. Run: web-accounts close ${name} --all, then open it again`);
  enableCompileCache(p("work/.compile-cache"));
  const { chromium } = createRequire(import.meta.url)(p("runtime/node_modules/playwright-core"));
  const browser = await chromium.connect(entry.endpoint);
  const context = browser.contexts()[0], cdp = await browser.newBrowserCDPSession();
  const ids = new WeakMap();
  const idOf = async (page) => {
    if (!ids.has(page)) {
      const session = await context.newCDPSession(page);
      ids.set(page, (await session.send("Target.getTargetInfo")).targetInfo.targetId);
      await session.detach();
    }
    return ids.get(page);
  };
  /** Every tab in the order Playwright CLI numbers them. */
  const tabs = async () => {
    const info = new Map((await cdp.send("Target.getTargets")).targetInfos.map((target) => [target.targetId, target]));
    const all = await Promise.all(context.pages().map(async (page) => {
      try {
        const id = await idOf(page), { windowId, bounds } = await cdp.send("Browser.getWindowForTarget", { targetId: id });
        const target = info.get(id);
        return { id, page, window: windowId, width: bounds.width, opener: target?.openerId ?? null, title: target?.title ?? "", url: target?.url ?? page.url() };
      } catch { return null; } // closed meanwhile
    }));
    return all.map((tab, index) => tab && { ...tab, index }).filter(Boolean);
  };
  return { browser, context, cdp, tabs, close: () => browser.close().catch(() => {}) };
}

/** The agent's tabs: those in its window, and popups and tabs opened from them. */
async function ownTabs(link, state) {
  const all = await link.tabs(), own = new Set(state.tabs);
  for (let size = -1; size !== own.size;) {
    size = own.size;
    for (const tab of all) if (tab.window === state.window || own.has(tab.opener)) own.add(tab.id);
  }
  const mine = all.filter((tab) => own.has(tab.id));
  // Closed openers stay known, so a sign-in popup still belongs to the agent after the page behind it closes.
  if (own.size !== state.tabs.length) {
    state.tabs = [...own];
    // The agent's command and the side panel both write the record, so change only this field.
    const now = readState(sessionOf(state.profile, state.agent));
    if (now?.since === state.since) writeState({ ...now, tabs: [...new Set([...now.tabs, ...own])] });
  }
  return mine;
}

async function closeTabs(link, state) {
  for (const tab of await ownTabs(link, state)) await link.cdp.send("Target.closeTarget", { targetId: tab.id }).catch(() => {});
}

/** Closes windows other agents left open and nobody used for KEEP_MS; a busy profile's Chrome never idles out by itself. */
async function closeForgotten(link, name, mine) {
  for (const state of liveStates().filter((item) => item.profile === name)) {
    const session = sessionOf(name, state.agent);
    if (session === mine || Date.now() - fs.statSync(stateFile(session)).mtimeMs < KEEP_MS) continue;
    await closeTabs(link, state);
    dropState(session);
  }
}
/** Notes that an agent or the user worked in these tabs. */
function markUsed(state) {
  const file = stateFile(sessionOf(state.profile, state.agent));
  try { if (Date.now() - fs.statSync(file).mtimeMs > KEEP_ALIVE_MS) fs.utimesSync(file, new Date(), new Date()); } catch { /* closed meanwhile */ }
}

/** Makes a tab the current one of the agent's Playwright session. */
async function selectTab(link, state, id) {
  const session = sessionOf(state.profile, state.agent);
  let result;
  for (let attempt = 0; attempt < 5; attempt++) {
    const tab = (await link.tabs()).find((item) => item.id === id);
    if (!tab) break;
    result = pw(state.profile, ["tab-select", String(tab.index)], { session });
    if (result.status === 0) {
      if (state.current !== id) { state.previous = state.current; state.current = id; writeState(state); }
      return;
    }
    await sleep(200);
  }
  if (result) show(result);
  fail("The tab is gone. See yours: web-accounts run " + state.profile + " tab-list");
}

async function newTab(link, options) {
  const { targetId } = await link.cdp.send("Target.createTarget", { url: "about:blank", ...options });
  await until(async () => (await link.tabs()).some((tab) => tab.id === targetId), 5_000, "Chrome did not open a tab");
  return targetId;
}

const tabLine = (tab, index, state) => `- ${index}: ${tab.id === state.current ? "(current) " : ""}[${tab.title}](${tab.url})`;
/** Keeps other agents' tabs out of the "Open tabs" list that Playwright CLI prints after some commands. */
async function onlyOwn(text, link, state) {
  if (!text.includes("### Open tabs\n")) return text;
  const mine = await ownTabs(link, state);
  return text.replace(/### Open tabs\n[\s\S]*?(?=\n### |$)/, () => `### Open tabs\n${mine.map((tab, index) => tabLine(tab, index, state)).join("\n")}`);
}

/** Resets the idle timer of the session that owns Chrome, so it stays open while agents work. */
function keepAlive(name, { force = false, wait = true } = {}) {
  const stamp = p("work", name, ".alive");
  let last = 0;
  try { last = fs.statSync(stamp).mtimeMs; } catch { /* never */ }
  if (!force && Date.now() - last < KEEP_ALIVE_MS) return;
  fs.writeFileSync(stamp, "");
  if (wait) pw(name, ["tab-list"]); else background(PLAYWRIGHT, [`-s=${name}`, "tab-list"], "keep-alive.log", displayEnv());
}

/** Opening and closing a profile by two agents at once would launch or close Chrome twice. */
async function withLock(name, work, file = p("work", `${name}.lock`)) {
  for (const end = Date.now() + 60_000; ;) {
    try { fs.writeFileSync(file, String(process.pid), { flag: "wx" }); break; } catch (error) { if (error.code !== "EEXIST") throw error; }
    const holder = Number(fs.readFileSync(file, "utf8"));
    if (!holder || !cmdline(holder)) { fs.rmSync(file, { force: true }); continue; }
    if (Date.now() > end) fail(`Another agent is opening or closing "${name}"; try again`);
    await sleep(200);
  }
  try { return await work(); } finally { fs.rmSync(file, { force: true }); }
}

// Drops the tabs Chrome would reopen; session cookies are stored separately and stay.
// Newer Chrome keeps them in both Sessions and Sessions_Encrypted.
const forgetTabs = (dir) => {
  for (const entry of fs.readdirSync(path.join(dir, "Default"), { withFileTypes: true }))
    if (entry.isDirectory() && /^Sessions(_|$)/.test(entry.name)) fs.rmSync(path.join(dir, "Default", entry.name), { recursive: true, force: true });
};

async function closeProfile(name, dir) {
  const chrome = chromeOf(dir);
  if (!chrome) return false;
  if (chrome.mode === "agent") quiet(pw(name, ["close"])); // the agents' sessions end with it
  else process.kill(chrome.pid, "SIGTERM"); // Chrome saves cookies on SIGTERM
  await until(() => !chromeOf(dir), 15_000, `Chrome for "${name}" (pid ${chrome.pid}) is still closing; try again`);
  liveStates(); // forgets the windows of this browser
  return true;
}

const domainOf = (value) => {
  if (!value) fail("Name a site, for example github.com");
  try { return new URL(value.includes("://") ? value : `https://${value}`).hostname.replace(/^www\./, "").toLowerCase(); }
  catch { return fail(`Not a site: ${value}`); }
};
const describe = (site) => [`profile=${site.profile}`, site.label && `label=${site.label}`, `via=${site.via}`,
  site.login && `login=${site.login}`, site.secret && `secret=${site.secret}`].filter(Boolean).join("  ");

const commands = {
  list([format]) {
    const data = load();
    const names = Object.keys(data.profiles);
    const modes = Object.fromEntries(names.map((name) => [name, chromeOf(p("profiles", name))?.mode ?? "closed"]));
    const browsers = Object.values(modes).includes("agent") ? sessionsList() : [];
    const windows = liveStates();
    const agents = (name) => (modes[name] === "agent" ? agentsIn(name, attachedTo(name, browsers)).length : 0);
    if (format === "--json") return console.log(JSON.stringify(names.map((name) => ({ name, google: data.profiles[name].google ?? null, default: name === data.default,
      state: modes[name], agents: agents(name),
      windows: windows.filter((state) => state.profile === name).map(({ agent, thread, since }) => ({ agent, thread, since })),
      sites: Object.entries(data.sites).flatMap(([domain, entries]) => entries.filter((entry) => entry.profile === name).map((entry) => ({ domain, label: entry.label ?? null }))) }))));
    if (!names.length) return console.log('No profiles yet. Create one: web-accounts add <name> --google <email>');
    for (const name of names) {
      const { google, note } = data.profiles[name];
      const state = modes[name] === "closed" ? "closed" : modes[name] === "agent" ? `open for agents: ${agents(name)}` : "sign-in window open";
      console.log(`${name}${name === data.default ? " (default)" : ""}  [${state}]${google ? `  google=${google}` : ""}${note ? `  ${note}` : ""}`);
      for (const [domain, entries] of Object.entries(data.sites))
        for (const entry of entries) if (entry.profile === name) console.log(`  ${domain}  ${describe(entry)}`);
    }
  },
  add(argv) {
    const { flags, rest: [name] } = parse(argv);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name ?? "")) fail("Profile names use lowercase letters, digits and hyphens");
    const data = load();
    if (data.profiles[name]) fail(`Profile "${name}" already exists`);
    const dir = p("profiles", name);
    fs.mkdirSync(path.join(dir, "Default"), { recursive: true, mode: 0o700 });
    // "Continue where you left off" also keeps cookies that sites mark as session-only.
    const prefs = path.join(dir, "Default/Preferences");
    if (!fs.existsSync(prefs)) fs.writeFileSync(prefs, JSON.stringify({ session: { restore_on_startup: 1 }, credentials_enable_service: false }));
    data.profiles[name] = { ...(flags.google && { google: flags.google }), ...(flags.note && { note: flags.note }) };
    if (!data.default) data.default = name;
    save(data);
    console.log(`Created "${name}"${data.default === name ? " as the default profile" : ""}. Sign in with: web-accounts login ${name}`);
  },
  async login([name, url]) {
    const data = load(), dir = profileDir(name, data);
    const chrome = chromeOf(dir);
    if (chrome?.mode === "agent") fail(`"${name}" is open for agents. Run first: web-accounts close ${name}`);
    await startDisplay();
    if (!chrome) forgetTabs(dir);
    const target = url ?? (data.profiles[name].google ? "https://accounts.google.com/" : "about:blank");
    // A plain Chrome with no automation: Google refuses sign-in in automated browsers.
    background("google-chrome", [`--user-data-dir=${dir}`, "--password-store=basic", "--no-first-run", "--no-default-browser-check",
      "--start-maximized", ...LOOK, target], `chrome-${name}.log`, displayEnv());
    await until(() => chromeOf(dir), 15_000, `Chrome did not start; see ${p("logs", `chrome-${name}.log`)}`);
    console.log(`Sign-in window for "${name}" is open. ${WHERE}\nWhen the user is done: web-accounts close ${name}`);
  },
  async open([name, url]) {
    const dir = profileDir(name);
    return withLock(name, async () => {
      const chrome = chromeOf(dir), mine = sessionOf(name);
      if (chrome?.mode === "login") fail(`The sign-in window for "${name}" is open. When the user is done: web-accounts close ${name}`);
      const attached = chrome ? attachedTo(name) : [];
      await startDisplay();
      if (!chrome) {
        forgetTabs(dir);
        const config = p("work", `${name}.config.json`);
        fs.writeFileSync(config, JSON.stringify({ browser: { browserName: "chromium", userDataDir: dir,
          launchOptions: { channel: "chrome", headless: false, chromiumSandbox: true, args: ["--start-maximized", ...LOOK] },
          contextOptions: { viewport: null } } }), { mode: 0o600 });
        // This session owns Chrome; agents never use it directly, so one agent leaving does not close the browser for the others.
        if (quiet(pw(name, ["open", "--headed", "--persistent", `--profile=${dir}`, `--config=${config}`, `--idle-timeout=${KEEP_MS}`]))) return 1;
      } else keepAlive(name, { force: true });
      const link = await connectTo(name);
      try {
        if (!attached.includes(mine) && quiet(pw(name, ["attach", name, `--idle-timeout=${IDLE_MS}`], { session: mine }))) return 1;
        const known = chrome && readState(mine);
        let state = known && !known.closed && known.chrome === chrome.pid ? known : null;
        const kept = state ? await ownTabs(link, state) : [];
        if (kept.length) {
          console.log(`"${name}" is already open for you.`);
          await selectTab(link, state, (kept.find((tab) => tab.id === state.current) ?? kept.at(-1)).id);
        } else {
          // A new Chrome comes with one blank window, and it becomes this agent's; otherwise the agent gets a new one.
          const id = chrome ? await newTab(link, { newWindow: true }) : (await link.tabs())[0].id;
          const { window } = (await link.tabs()).find((tab) => tab.id === id);
          state = { profile: name, agent: AGENT, thread: process.env.BB_THREAD_ID ?? null, chrome: chromeOf(dir).pid, window, tabs: [id], current: null, previous: null, since: Date.now() };
          await selectTab(link, state, id);
        }
        await closeForgotten(link, name, mine); // only now: Chrome quits when its last window closes
        const result = pw(name, url ? ["goto", url] : ["snapshot"], { session: mine });
        result.stdout = await onlyOwn(result.stdout, link, state);
        show(result);
        const others = agentsIn(name).filter((session) => session !== mine);
        if (others.length) console.log(`\n${others.length} other agent(s) work in "${name}" too, each in its own window.`);
        return result.status;
      } finally { await link.close(); }
    });
  },
  async run([name, command, ...args]) {
    const dir = profileDir(name);
    if (!command) fail("Usage: web-accounts run <profile> <playwright command> [args]. Commands: web-accounts run-help");
    if (BLOCKED.has(command) || command.startsWith("-")) fail(`"${command}" is not available here: it would replace the session or print its cookies`);
    if (args.some((arg) => /^(-s|--session)(=|$)/.test(arg))) fail("The profile name already selects the session");
    const chrome = chromeOf(dir), session = sessionOf(name);
    if (chrome?.mode !== "agent") fail(`"${name}" is not open. Run first: web-accounts open ${name} <url>`);
    const state = readState(session);
    if (state && (state.closed || state.chrome !== chrome.pid)) fail(`Your tabs in "${name}" were closed. Run: web-accounts open ${name} [url]`);
    const act = (...argv) => {
      const result = pw(name, argv, { session });
      if (result.status !== 0 && /is not open, please run open first/.test(result.stdout + result.stderr))
        fail(`You have no tab in "${name}" yet, or it was unused for ${IDLE_MS / 3_600_000} hours. Run: web-accounts open ${name} [url]`);
      return result;
    };
    const argv = [command, ...args.map((arg) => arg.replace(/^--(filename|path)=(?!\/)(.+)$/s, (_, key, file) => `--${key}=${path.resolve(file)}`))];
    // A session opened before agents had their own windows.
    if (!state) { const result = act(...argv); keepAlive(name); return show(result); }

    const link = await connectTo(name);
    try {
      let mine = await ownTabs(link, state);
      if (!mine.length) { writeState({ ...state, closed: true }); fail(`Your tabs in "${name}" were closed. Run: web-accounts open ${name} [url]`); }
      const currentGone = !mine.some((tab) => tab.id === state.current);
      if (currentGone) {
        const next = mine.find((tab) => tab.id === state.previous) ?? mine.at(-1);
        await selectTab(link, state, next.id);
        console.log(`Your tab was closed; you are now in: ${next.title || next.url}`);
        // References from the closed page could hit something else here.
        if (!/^(snapshot|goto|reload|screenshot|tab-.*)$/.test(command)) { console.log(`"${command}" was not run. Take a snapshot of this tab first.`); return 1; }
      }
      const list = async () => { mine = await ownTabs(link, state); console.log(mine.map((tab, index) => tabLine(tab, index, state)).join("\n")); };
      const pick = (value) => mine[/^\d+$/.test(value ?? "") ? Number(value) : -1] ?? fail(`You have tabs 0-${mine.length - 1}. See: web-accounts run ${name} tab-list`);
      keepAlive(name);
      markUsed(state);
      if (command === "tab-list") { await list(); return 0; }
      if (command === "tab-select") { await selectTab(link, state, pick(args[0]).id); await list(); return 0; }
      if (command === "tab-close") {
        const tab = args[0] === undefined ? mine.find((item) => item.id === state.current) : pick(args[0]);
        if (mine.length === 1) fail(`This is your last tab. To finish: web-accounts close ${name}`);
        // Leave the tab before it closes, or the session would move to another agent's tab.
        if (tab.id === state.current) await selectTab(link, state, (mine.find((item) => item.id === state.previous && item.id !== tab.id) ?? mine.filter((item) => item.id !== tab.id).at(-1)).id);
        await link.cdp.send("Target.closeTarget", { targetId: tab.id });
        await until(async () => !(await link.tabs()).some((item) => item.id === tab.id), 5_000, "The tab did not close");
        await list();
        return 0;
      }
      if (command === "tab-new") {
        const id = await withLock(name, async () => {
          // Chrome adds a tab to the window that was active last.
          await mine.find((tab) => tab.id === state.current).page.bringToFront();
          return newTab(link, {});
        });
        state.tabs.push(id);
        await selectTab(link, state, id);
        if (args[0] === undefined) { await list(); return 0; }
        argv.splice(0, argv.length, "goto", ...args);
      }
      const result = act(...argv);
      result.stdout = await onlyOwn(result.stdout, link, state);
      return show(result);
    } finally { await link.close(); }
  },
  "run-help"() { return spawnSync(PLAYWRIGHT, ["--help"], { stdio: "inherit" }).status ?? 1; },
  async remove(argv) {
    const { flags, rest: [name] } = parse(argv);
    const data = load(), dir = profileDir(name, data);
    if (flags.yes !== true) fail(`This deletes "${name}" and every sign-in in it. Only on the user's request: web-accounts remove ${name} --yes`);
    await closeProfile(name, dir);
    delete data.profiles[name];
    if (data.default === name) data.default = null;
    for (const [domain, entries] of Object.entries(data.sites)) {
      const kept = entries.filter((entry) => entry.profile !== name);
      if (kept.length) data.sites[domain] = kept; else delete data.sites[domain];
    }
    save(data);
    for (const leftover of [dir, p("work", name), p("work", `${name}.config.json`), p("logs", `chrome-${name}.log`)]) fs.rmSync(leftover, { recursive: true, force: true });
    console.log(`Deleted "${name}" with its sign-ins and sites.${data.default === null && Object.keys(data.profiles).length ? " There is no default profile now: web-accounts default <profile>" : ""}`);
  },
  default([name]) {
    const data = load();
    if (name === undefined) {
      if (!data.default) { console.log("No default profile. The user picks one on the Аккаунты page, or: web-accounts default <profile>"); return 3; }
      const { google } = data.profiles[data.default];
      return console.log(`${data.default}${google ? `  google=${google}` : ""}`);
    }
    profileDir(name, data);
    save({ ...data, default: name });
    console.log(`"${name}" is now the default profile.`);
  },
  async close(argv) {
    const { flags, rest: [name] } = parse(argv);
    const dir = profileDir(name);
    return withLock(name, async () => {
      const chrome = chromeOf(dir), mine = sessionOf(name, typeof flags.agent === "string" ? flags.agent : AGENT);
      if (!chrome) return console.log(`"${name}" was not open.`);
      const others = chrome.mode === "agent" && flags.all !== true ? agentsIn(name).filter((session) => session !== mine) : [];
      if (!others.length) {
        await closeProfile(name, dir);
        return console.log(`Closed "${name}"; its sign-ins are saved.`);
      }
      // Other agents still work here: close only this agent's tabs and leave Chrome open.
      const state = readState(mine), attached = attachedTo(name).includes(mine);
      if (!state && attached) quiet(pw(name, ["tab-close"], { session: mine }));
      if (attached) quiet(pw(name, ["detach"], { session: mine }));
      if (state && state.chrome === chrome.pid) {
        const link = await connectTo(name);
        try { await closeTabs(link, state); } finally { await link.close(); }
      }
      dropState(mine);
      console.log(`Closed your tabs in "${name}". ${others.length} other agent(s) still work there, so Chrome stays open.`);
    });
  },
  /** Brings an agent's window to the front of the screen on the Аккаунты page. */
  async show([name, agent]) {
    const state = liveStates().find((item) => item.profile === name && item.agent === agent) ?? fail("This agent has no open tabs");
    const link = await connectTo(name);
    try {
      const mine = await ownTabs(link, state);
      await (mine.find((tab) => tab.id === state.current) ?? mine.at(-1) ?? fail("This agent has no open tabs")).page.bringToFront();
    } finally { await link.close(); }
  },
  /** For the plugin: shows a thread's tabs as JSON lines on stdout and takes the user's input on stdin. */
  async stream([thread]) {
    if (!thread) fail("Usage: web-accounts stream <bb thread>");
    const { streamTabs } = await import("./stream.mjs");
    await streamTabs({ thread, input: createInterface({ input: process.stdin }), liveStates, readState: (state) => readState(sessionOf(state.profile, state.agent)), writeState, connectTo, ownTabs, withLock, used: (state) => { keepAlive(state.profile, { wait: false }); markUsed(state); }, agentsDir: p("agents") });
  },
  find([site]) {
    const domain = domainOf(site), { sites } = load();
    const key = Object.keys(sites).filter((known) => domain === known || domain.endsWith(`.${known}`)).sort((a, b) => b.length - a.length)[0];
    if (!key) { console.log(`No account saved for ${domain}.`); return 3; }
    for (const entry of sites[key]) console.log(`${key}  ${describe(entry)}`);
  },
  site([action, ...argv]) {
    const { flags, rest: [site, profile] } = parse(argv);
    const domain = domainOf(site), data = load();
    profileDir(profile, data);
    const entries = data.sites[domain] ?? [];
    const others = entries.filter((entry) => !(entry.profile === profile && (entry.label ?? "") === (flags.label ?? "")));
    if (action === "add") {
      const via = flags.via ?? "google";
      if (!["google", "password", "other"].includes(via)) fail("--via is google, password or other");
      if (flags.secret && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(flags.secret)) fail("--secret is the variable NAME in secrets.env, never the password");
      data.sites[domain] = [...others, { profile, via, ...(flags.label && { label: flags.label }), ...(flags.login && { login: flags.login }), ...(flags.secret && { secret: flags.secret }) }];
    } else if (action === "remove") {
      if (others.length === entries.length) fail(`No such account for ${domain}`);
      if (others.length) data.sites[domain] = others; else delete data.sites[domain];
    } else fail("Usage: web-accounts site add|remove <site> <profile> [--via google|password|other] [--label L] [--login L] [--secret NAME]");
    save(data);
    console.log(`Saved ${domain}.`);
  },
  async screen([action = "status"]) {
    if (action === "start") { await startDisplay(); console.log(`The screen is on. ${WHERE}`); }
    else if (action === "status") console.log(vncPid() ? `The screen is on. ${WHERE}` : "The screen is off. Start: web-accounts screen start");
    else if (action === "stop") {
      const open = Object.keys(load().profiles).filter((name) => chromeOf(p("profiles", name)));
      if (open.length) fail(`Close these profiles first: ${open.join(", ")}`);
      for (const pid of [wmPid(), vncPid()]) if (pid) process.kill(pid, "SIGTERM");
      console.log("The screen is off.");
    } else fail("Usage: web-accounts screen start|status|stop");
  },
};

const HELP = `web-accounts: signed-in Chrome profiles for agents

  list [--json]                            profiles, their state and sites
  default [profile]                        show or set the profile agents use unless told otherwise
  find <site>                              which profiles have an account on a site (exit 3: none)
  add <profile> [--google <email>] [--note <text>]
  login <profile> [url]                    plain Chrome on the screen, for the user to sign in
  open <profile> [url]                     open the profile for agents; each agent (bb thread) gets its own window
  run <profile> <command> [args]           snapshot, click, fill, goto, screenshot, ... (run-help lists all)
  close <profile> [--all]                  close your tabs, and Chrome when no other agent uses it; --all closes it for everyone
  remove <profile> --yes                   delete the profile, its sign-ins and sites
  site add|remove <site> <profile> [--via google|password|other] [--label L] [--login L] [--secret NAME]
  screen start|status|stop

Data: ${ROOT}`;

const [command, ...argv] = process.argv.slice(2);
try {
  init();
  if (!command || command === "help" || command === "--help") console.log(HELP);
  else if (!Object.hasOwn(commands, command)) fail(`Unknown command "${command}"\n\n${HELP}`);
  else process.exitCode = (await commands[command](argv)) ?? 0;
} catch (error) {
  if (!(error instanceof UserError)) throw error;
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
