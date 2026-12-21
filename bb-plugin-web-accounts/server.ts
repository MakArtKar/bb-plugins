// The Аккаунты page and the browser rules for agents. bin/web-accounts.mjs owns the profiles,
// Chrome and the screen; this plugin runs it, relays the screen's VNC socket and tells agents
// which browser and profile to use.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const HERE = dirname(fileURLToPath(import.meta.url));
// server.ts runs from the plugin folder; a built dist/server.js runs one level down.
const TOOL = [join(HERE, "bin/web-accounts.mjs"), join(HERE, "../bin/web-accounts.mjs")].find((file) => existsSync(file)) ?? join(HERE, "bin/web-accounts.mjs");
const LINK = join(homedir(), ".local/bin/web-accounts");
const DATA = join(homedir(), ".local/share/web-accounts");
const SCREEN = join(DATA, "screen/vnc.sock");

const profile = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Латинские строчные буквы, цифры и дефис");
const profilesSchema = z.array(z.object({
  name: z.string(),
  google: z.string().nullable(),
  default: z.boolean(),
  state: z.enum(["closed", "login", "agent"]),
  /** Agents with their own tab in the profile's Chrome. */
  agents: z.number(),
  sites: z.array(z.object({ domain: z.string(), label: z.string().nullable() })),
}));
export type Profile = z.infer<typeof profilesSchema>[number];

export const contract = defineRpcContract({
  profiles: { input: z.null(), output: profilesSchema },
  add: { input: z.object({ profile, google: z.email().nullable() }).strict(), output: z.null() },
  login: { input: z.object({ profile }).strict(), output: z.null() },
  close: { input: z.object({ profile }).strict(), output: z.null() },
  remove: { input: z.object({ profile }).strict(), output: z.null() },
  setDefault: { input: z.object({ profile }).strict(), output: z.null() },
});

const run = promisify(execFile);
async function tool(...args: string[]): Promise<string> {
  try {
    return (await run(process.execPath, [TOOL, ...args], { timeout: 45_000 })).stdout;
  } catch (cause) {
    const stderr = cause instanceof Error && "stderr" in cause ? String(cause.stderr).trim() : "";
    throw new Error(stderr.replace(/^Error: /, "") || String(cause));
  }
}

/** Puts `web-accounts` on agents' PATH, pointing at this plugin's copy. Leaves a file someone else put there alone. */
function linkTool(bb: BbPluginApi) {
  try {
    const current = lstatSync(LINK, { throwIfNoEntry: false });
    if (current && !current.isSymbolicLink()) return bb.log.warn(`${LINK} is not a link; leaving it`);
    if (current && readlinkSync(LINK) === TOOL) return;
    if (current) rmSync(LINK);
    mkdirSync(dirname(LINK), { recursive: true });
    symlinkSync(TOOL, LINK);
  } catch (cause) {
    bb.log.warn(`could not link ${LINK}: ${String(cause)}`);
  }
}

const accountsSchema = z.object({
  profiles: z.record(z.string(), z.object({ google: z.string().optional() }).loose()),
  default: z.string().nullable().optional(),
}).loose();

/** The browser rules every agent thread gets, with the current default profile. */
function browserRules(): string {
  let accounts: z.infer<typeof accountsSchema> | null = null;
  try { accounts = accountsSchema.parse(JSON.parse(readFileSync(join(DATA, "accounts.json"), "utf8"))); } catch { /* no profiles yet */ }
  const names = Object.keys(accounts?.profiles ?? {});
  const describe = (name: string) => { const google = accounts?.profiles[name]?.google; return google ? `\`${name}\` (${google})` : `\`${name}\``; };
  const chosen = accounts?.default && names.includes(accounts.default) ? accounts.default : null;
  const others = names.filter((name) => name !== chosen);
  const which = names.length === 0
    ? "No profiles exist yet. If a task needs a browser, ask the user to add their account on the Аккаунты page in bb."
    : chosen === null
      ? `No default profile is set. Ask the user which account to use (${names.map(describe).join(", ")}), and suggest they mark it as the default on the Аккаунты page.`
      : [
        `The user's main account is the default profile ${describe(chosen)}: "my account", "my mail" and any request that names no account mean this one.`,
        // Claude Code puts the email of its own subscription into every thread, and agents took it for the user's main account.
        "An email address elsewhere in your context, such as `userEmail` or the git author, is only the login of that tool. It does not show which account to use, even when it matches another profile.",
        "Claude's Google connectors (Gmail, Calendar, Drive tools) may be linked to a different account: check which one before you use them, and use the browser for the main account's data.",
        ...(others.length ? [
          `Use another profile (${others.map(describe).join(", ")}) only when the user names that account in their request.`,
          `If \`${chosen}\` is not signed in to a site, tell the user and ask how to proceed; do not try the other profiles.`,
        ] : []),
      ].join(" ");
  return [
    "## Web browser",
    "For any task that needs a web browser, use this server's signed-in Chrome profiles through the `web-accounts` command; read the `browser` skill first.",
    "Do not use bb's built-in browser (`bb browser`, Browser Automation), Claude in Chrome, computer use, or a browser you start yourself (Playwright, Puppeteer, headless Chrome). Plain web fetch and web search tools are fine for reading public pages.",
    which,
  ].join("\n");
}

export default function plugin(bb: BbPluginApi) {
  linkTool(bb);

  bb.agents.contributeInstructions(() => browserRules());

  bb.rpc.register(contract, {
    profiles: async () => profilesSchema.parse(JSON.parse(await tool("list", "--json"))),
    add: async ({ profile, google }) => { await tool("add", profile, ...(google ? [`--google=${google}`] : [])); return null; },
    login: async ({ profile }) => { await tool("login", profile); return null; },
    // The user closes the browser for every agent in it.
    close: async ({ profile }) => { await tool("close", profile, "--all"); return null; },
    remove: async ({ profile }) => { await tool("remove", profile, "--yes"); return null; },
    setDefault: async ({ profile }) => { await tool("default", profile); return null; },
  });

  // Default "local" auth: only a device signed in to this bb, from bb's own origin.
  bb.http.experimental_websocket("/screen", () => {
    let screen: Socket | null = null;
    let closed = false;
    const early: Uint8Array[] = [];
    return {
      onOpen: async (socket) => {
        try { await tool("screen", "start"); } catch (cause) {
          bb.log.error(`screen: ${String(cause)}`);
          socket.close(1011, "screen did not start");
          return;
        }
        if (closed) return;
        screen = connect(SCREEN);
        screen.on("data", (data) => socket.send(new Uint8Array(data)));
        screen.on("error", (cause) => bb.log.warn(`screen: ${cause.message}`));
        screen.on("close", () => { if (!closed) socket.close(1011, "screen closed"); });
        for (const data of early.splice(0)) screen.write(data);
      },
      onMessage: (_socket, data) => {
        if (typeof data === "string") return;
        if (screen) screen.write(data); else early.push(data);
      },
      onClose: () => { closed = true; screen?.destroy(); },
      onError: () => { closed = true; screen?.destroy(); },
    };
  });
}
