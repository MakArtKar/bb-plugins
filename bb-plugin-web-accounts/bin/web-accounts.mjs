#!/usr/bin/env node
// Persistent signed-in Chrome profiles for agents, on a virtual screen the user sees in bb (plugin web-accounts).
// Data lives in ~/.local/share/web-accounts (0700). The plugin links this file to ~/.local/bin/web-accounts.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

process.umask(0o077);
const ROOT = process.env.WEB_ACCOUNTS_HOME || path.join(os.homedir(), ".local/share/web-accounts");
const DISPLAY_NUM = Number(process.env.WEB_ACCOUNTS_DISPLAY || 57);
const IDLE_MS = 2 * 60 * 60 * 1000;
// Chrome draws at twice the pixels so it looks sharp on Retina screens; the bb page shows the screen at half size.
// Keep in sync with SCALE in the web-accounts plugin.
const SCALE = 2;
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
  for (const dir of ["", "profiles", "work", "screen", "logs", ".playwright"]) fs.mkdirSync(p(dir), { recursive: true, mode: 0o700 });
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
const displayEnv = () => ({ ...process.env, DISPLAY: `:${DISPLAY_NUM}`, XAUTHORITY: XAUTH, FONTCONFIG_FILE: p("fonts.conf") });

function background(command, args, log, env = process.env) {
  const out = fs.openSync(p("logs", log), "a", 0o600);
  const child = spawn(command, args, { detached: true, stdio: ["ignore", out, out], env, cwd: ROOT });
  child.on("error", () => {});
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

async function until(check, ms, message) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const value = check(); if (value) return value; }
  fail(message);
}

async function startDisplay() {
  if (!vncPid()) {
    if (fs.existsSync(`/tmp/.X11-unix/X${DISPLAY_NUM}`)) fail(`Display :${DISPLAY_NUM} is already used by another program; set WEB_ACCOUNTS_DISPLAY`);
    fs.rmSync(XAUTH, { force: true });
    fs.rmSync(SOCKET, { force: true });
    const cookie = spawnSync("xauth", ["-f", XAUTH, "add", `:${DISPLAY_NUM}`, "MIT-MAGIC-COOKIE-1", randomBytes(16).toString("hex")]);
    if (cookie.status !== 0) fail("xauth failed; is xauth installed?");
    const pid = background("Xtigervnc", [`:${DISPLAY_NUM}`, "-rfbport=-1", `-rfbunixpath=${SOCKET}`, "-rfbunixmode=384",
      "-SecurityTypes=None", "-auth", XAUTH, "-nolisten", "tcp", "-geometry", `${1440 * SCALE}x${900 * SCALE}`, "-depth", "24",
      "-AlwaysShared=1", "-SendPrimary=0", "-SetPrimary=0", "-desktop=web-accounts"], "xvnc.log");
    fs.writeFileSync(p("screen/xvnc.pid"), String(pid));
    await until(() => vncPid() && fs.existsSync(SOCKET) && fs.existsSync(`/tmp/.X11-unix/X${DISPLAY_NUM}`), 10_000, `The screen did not start; see ${p("logs/xvnc.log")}`);
  }
  if (!wmPid()) fs.writeFileSync(p("screen/openbox.pid"), String(background("openbox", [], "openbox.log", displayEnv())));
}

const WHERE = "The user sees it in bb: sidebar → Аккаунты (/plugins/web-accounts/accounts).";

function playwright(name, args, { capture = false } = {}) {
  const cwd = p("work", name);
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const env = { ...displayEnv(), PLAYWRIGHT_MCP_SECRETS_FILE: SECRETS };
  const result = spawnSync(PLAYWRIGHT, [`-s=${name}`, ...args], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) fail(`Playwright CLI did not run: ${result.error.message}`);
  const absolute = (text) => text.replaceAll("](.playwright-cli/", `](${cwd}/.playwright-cli/`);
  if (!capture || result.status !== 0) { process.stdout.write(absolute(result.stdout)); process.stderr.write(absolute(result.stderr)); }
  return result.status ?? 1;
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
  if (chrome.mode === "agent") playwright(name, ["close"], { capture: true });
  else process.kill(chrome.pid, "SIGTERM"); // Chrome saves cookies on SIGTERM
  await until(() => !chromeOf(dir), 15_000, `Chrome for "${name}" (pid ${chrome.pid}) is still closing; try again`);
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
    if (format === "--json") return console.log(JSON.stringify(names.map((name) => ({ name, google: data.profiles[name].google ?? null, default: name === data.default,
      state: chromeOf(p("profiles", name))?.mode ?? "closed",
      sites: Object.entries(data.sites).flatMap(([domain, entries]) => entries.filter((entry) => entry.profile === name).map((entry) => ({ domain, label: entry.label ?? null }))) }))));
    if (!names.length) return console.log('No profiles yet. Create one: web-accounts add <name> --google <email>');
    for (const name of names) {
      const { google, note } = data.profiles[name];
      const chrome = chromeOf(p("profiles", name));
      const state = !chrome ? "closed" : chrome.mode === "agent" ? "open for agents" : "sign-in window open";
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
    const chrome = chromeOf(dir);
    if (chrome?.mode === "login") fail(`The sign-in window for "${name}" is open. When the user is done: web-accounts close ${name}`);
    if (chrome) { console.log(`"${name}" is already open; another thread may be using it. Work in your own tab (tab-new).`); return url ? playwright(name, ["tab-new", url]) : 0; }
    await startDisplay();
    forgetTabs(dir);
    const config = p("work", `${name}.config.json`);
    fs.writeFileSync(config, JSON.stringify({ browser: { browserName: "chromium", userDataDir: dir,
      launchOptions: { channel: "chrome", headless: false, chromiumSandbox: true, args: ["--start-maximized", ...LOOK] },
      contextOptions: { viewport: null } } }), { mode: 0o600 });
    return playwright(name, ["open", ...(url ? [url] : []), "--headed", "--persistent", `--profile=${dir}`, `--config=${config}`, `--idle-timeout=${IDLE_MS}`]);
  },
  run([name, command, ...args]) {
    const dir = profileDir(name);
    if (!command) fail("Usage: web-accounts run <profile> <playwright command> [args]. Commands: web-accounts run-help");
    if (BLOCKED.has(command) || command.startsWith("-")) fail(`"${command}" is not available here: it would replace the session or print its cookies`);
    if (args.some((arg) => /^(-s|--session)(=|$)/.test(arg))) fail("The profile name already selects the session");
    if (chromeOf(dir)?.mode !== "agent") fail(`"${name}" is not open. Run first: web-accounts open ${name} <url>`);
    return playwright(name, [command, ...args.map((arg) => arg.replace(/^--(filename|path)=(?!\/)(.+)$/s, (_, key, file) => `--${key}=${path.resolve(file)}`))]);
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
  async close([name]) {
    console.log(await closeProfile(name, profileDir(name)) ? `Closed "${name}"; its sign-ins are saved.` : `"${name}" was not open.`);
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
  open <profile> [url]                     open the profile for agents
  run <profile> <command> [args]           snapshot, click, fill, goto, screenshot, ... (run-help lists all)
  close <profile>                          close Chrome and keep the sign-ins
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
