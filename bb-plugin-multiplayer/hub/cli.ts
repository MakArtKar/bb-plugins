#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The hub as its own process, and the commands that run its teams.
//
// The data directory holds hub.json (teams, members, token and invite hashes)
// and config.json (the address members use). Commands that change teams edit
// hub.json under a lock; a running hub picks the change up within seconds.
// $MULTIPLAYER_HUB_PORT and $MULTIPLAYER_HUB_DATA set the defaults of --port
// and --data.

import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { guessHubUrl } from "./address.ts";
import { encodeInviteCode, type Role } from "./protocol.ts";
import { MultiplayerHub } from "./server.ts";
import {
  FileHubStore,
  addMember,
  createInvite,
  createTeam,
  findTeam,
  liveInvites,
  removeMember,
  revokeInvite,
  setMemberRole,
  type HubStore,
  type StoredTeam,
} from "./store.ts";

const USAGE = `Usage:
  multiplayer-hub start [--background] [--url <address members use>] [--team <name>] [--port 47900] [--host 0.0.0.0]
      Run the hub for other machines. On the first start it makes a team and
      prints the code its owner pastes in bb. --background keeps it running
      after you log out (log in <data>/hub.log).
  multiplayer-hub stop
      Stop a hub started with --background.
  multiplayer-hub serve [--host 127.0.0.1] [--port 47900]
      Run the hub, nothing else.

  multiplayer-hub create-team <name> [--json]      a new team and its owner code
  multiplayer-hub teams [--json]
  multiplayer-hub invite [--team <team>] [--admin] [--json]
      a code for one person, valid 7 days
  multiplayer-hub invites [--team <team>] [--json]
  multiplayer-hub revoke <invite id> [--team <team>]
  multiplayer-hub members [--team <team>] [--json]
  multiplayer-hub role <member id> admin|member [--team <team>]
  multiplayer-hub remove <member id> [--team <team>]
  multiplayer-hub add-member <name> [--team <team>] [--admin] [--reissue] [--json]
      a member token for scripts (people join with invite codes)

Every command takes --data <dir> (default $MULTIPLAYER_HUB_DATA or ~/.multiplayer-hub).
Codes carry the address from --url, saved by start; pass --url to any command to change it.`;

interface HubConfig {
  url?: string;
}

async function readConfig(dataDir: string): Promise<HubConfig> {
  try {
    return JSON.parse(await readFile(join(dataDir, "config.json"), "utf8")) as HubConfig;
  } catch {
    return {};
  }
}

async function writeConfig(dataDir: string, config: HubConfig): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function isPrivateUrl(url: string): boolean {
  const host = new URL(url).hostname;
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(host) || host === "localhost";
}

/** A fresh owner code for a team nobody joined yet; older unused ones stop working. */
async function ownerCode(store: HubStore, team: StoredTeam, url: string): Promise<string> {
  for (const invite of team.invites) {
    if (invite.owner && invite.createdBy === null) await revokeInvite(store, team.id, invite.id);
  }
  const { secret } = await createInvite(store, { team: team.id, role: "admin", owner: true });
  return encodeInviteCode({ hubUrl: url, secret, teamName: team.name });
}

function codeBlock(title: string, code: string): string {
  return [title, "", `  ${code}`, "", "Paste it in bb: Settings > Multiplayer > Join a team. It works once, for 7 days.", ""].join("\n");
}

const PID_FILE = "hub.pid";

async function readPid(dataDir: string): Promise<number | null> {
  const pid = Number.parseInt((await readFile(join(dataDir, PID_FILE), "utf8").catch(() => "")).trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

async function healthy(port: number): Promise<boolean> {
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1_000) });
    return answer.ok && ((await answer.json()) as { service?: string }).service === "multiplayer-hub";
  } catch {
    return false;
  }
}

/** Run `serve` as a process of its own that outlives this one. */
async function startInBackground(dataDir: string, host: string, port: number): Promise<{ port: number; pid: number | null; error: string | null }> {
  const running = await readPid(dataDir);
  if (running !== null && (await healthy(port))) return { port, pid: running, error: null };
  if (await healthy(port)) return { port, pid: null, error: null };
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const logPath = join(dataDir, "hub.log");
  const logFile = openSync(logPath, "a", 0o600);
  const script = process.argv[1]!;
  const child = spawn(process.execPath, [...process.execArgv, script, "serve", "--host", host, "--port", String(port), "--data", dataDir], {
    detached: true,
    stdio: ["ignore", logFile, logFile],
  });
  child.unref();
  if (child.pid !== undefined) await writeFile(join(dataDir, PID_FILE), `${child.pid}\n`, { mode: 0o600 });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await healthy(port)) return { port, pid: child.pid ?? null, error: null };
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const tail = (await readFile(logPath, "utf8").catch(() => "")).trim().split("\n").slice(-5).join("\n");
  return { port, pid: null, error: `The hub did not start on port ${port}.${tail === "" ? "" : `\n${tail}`}` };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      data: { type: "string" },
      team: { type: "string" },
      url: { type: "string" },
      json: { type: "boolean" },
      admin: { type: "boolean" },
      reissue: { type: "boolean" },
      background: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help === true || command === undefined || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined && values.help !== true ? 1 : 0;
  }
  const dataDir = resolve(
    values.data ?? process.env.MULTIPLAYER_HUB_DATA ?? join(homedir(), ".multiplayer-hub"),
  );
  const store = new FileHubStore(join(dataDir, "hub.json"));
  const config = await readConfig(dataDir);
  const port = Number(values.port ?? process.env.MULTIPLAYER_HUB_PORT ?? 47900);
  if (values.url !== undefined && values.url !== config.url) {
    config.url = values.url;
    await writeConfig(dataDir, config);
  }
  const url = () => config.url ?? guessHubUrl(port);
  const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  const state = async () => (await store.load()) ?? { version: 2 as const, teams: [] };

  /** Make the first team if there is none, and say how to join the teams nobody joined yet. */
  const announce = async (bound: number): Promise<string> => {
    if (config.url === undefined) {
      config.url = guessHubUrl(bound);
      await writeConfig(dataDir, config);
    }
    if ((await state()).teams.length === 0) {
      await createTeam(store, values.team ?? `${hostname()} team`);
    }
    const lines = [`Multiplayer hub is running. Members connect to ${config.url}`, ""];
    if (config.url.startsWith("ws://") && !isPrivateUrl(config.url)) {
      lines.push(
        "Traffic to this address is not encrypted. For the open internet, put the hub",
        "behind HTTPS and start it with --url wss://<your domain>.",
        "",
      );
    }
    for (const team of (await state()).teams) {
      if (team.members.length > 0) continue;
      lines.push(codeBlock(`Owner code for ${team.name}:`, await ownerCode(store, team, config.url)));
    }
    return lines.join("\n");
  };

  switch (command) {
    case "start":
    case "serve": {
      const host = values.host ?? (command === "start" ? "0.0.0.0" : "127.0.0.1");
      if (command === "start" && values.background === true) {
        const started = await startInBackground(dataDir, host, port);
        if (started.error !== null) {
          process.stderr.write(`${started.error}\n`);
          return 1;
        }
        out(await announce(started.port));
        out(`The hub runs in the background${started.pid === null ? "" : ` (pid ${started.pid})`}. Log: ${join(dataDir, "hub.log")}\nStop it: node ${relative(process.cwd(), process.argv[1]!) || process.argv[1]} stop`);
        return 0;
      }
      const hub = await MultiplayerHub.create({
        store,
        reloadIntervalMs: 3_000,
        logger: {
          info: (message, data) => log("info", message, data),
          warn: (message, data) => log("warn", message, data),
        },
      });
      const bound = await hub.listen({ host, port });
      log("info", "hub ready", { port: bound, dataDir });
      if (command === "start") {
        out(await announce(bound));
        await hub.reload();
      }
      const shutdown = () => {
        log("info", "shutting down");
        void hub.close().then(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return await new Promise<number>(() => {});
    }
    case "stop": {
      const pid = await readPid(dataDir);
      if (pid === null) {
        out("No hub runs in the background.");
        return 0;
      }
      process.kill(pid, "SIGTERM");
      await rm(join(dataDir, PID_FILE), { force: true });
      out(`Stopped the hub (pid ${pid}).`);
      return 0;
    }
    case "create-team": {
      const name = rest.join(" ").trim();
      if (name === "") {
        process.stderr.write(`create-team needs a name\n${USAGE}\n`);
        return 1;
      }
      const team = await createTeam(store, name);
      const code = await ownerCode(store, team, url());
      out(values.json === true ? JSON.stringify({ team: { id: team.id, name: team.name }, code }) : codeBlock(`Made ${team.name}. Its owner code:`, code));
      return 0;
    }
    case "teams": {
      const teams = (await state()).teams;
      if (values.json === true) {
        out(JSON.stringify(teams.map((team) => ({ id: team.id, name: team.name, members: team.members.length }))));
      } else if (teams.length === 0) {
        out("No teams yet. Run: multiplayer-hub create-team <name>");
      } else {
        for (const team of teams) out(`${team.id}\t${team.name}\t${team.members.length} members`);
      }
      return 0;
    }
    case "invite": {
      const role: Role = values.admin === true ? "admin" : "member";
      const { team, invite, secret } = await createInvite(store, { team: values.team, role });
      const code = encodeInviteCode({ hubUrl: url(), secret, teamName: team.name });
      out(
        values.json === true
          ? JSON.stringify({ team: { id: team.id, name: team.name }, invite: { id: invite.id, role, expiresAt: invite.expiresAt }, code })
          : codeBlock(`Invite to ${team.name}${role === "admin" ? " as an admin" : ""} (${invite.id}):`, code),
      );
      return 0;
    }
    case "invites": {
      const team = findTeam(await state(), values.team);
      const invites = liveInvites(team);
      if (values.json === true) {
        out(JSON.stringify(invites.map(({ id, role, createdAt, expiresAt, createdBy }) => ({ id, role, createdAt, expiresAt, createdBy }))));
      } else if (invites.length === 0) {
        out(`No open invites to ${team.name}.`);
      } else {
        for (const invite of invites) {
          out(`${invite.id}\t${invite.role}\tuntil ${new Date(invite.expiresAt).toISOString().slice(0, 16)}\tby ${invite.createdBy ?? "hub"}`);
        }
      }
      return 0;
    }
    case "revoke": {
      const id = rest[0];
      if (id === undefined) {
        process.stderr.write(`revoke needs an invite id\n${USAGE}\n`);
        return 1;
      }
      const revoked = await revokeInvite(store, values.team, id);
      out(revoked ? `Revoked ${id}.` : `No invite ${id}.`);
      return revoked ? 0 : 1;
    }
    case "members": {
      const team = findTeam(await state(), values.team);
      if (values.json === true) {
        out(JSON.stringify(team.members.map(({ id, name, role, createdAt }) => ({ id, name, role, createdAt }))));
      } else if (team.members.length === 0) {
        out(`Nobody in ${team.name} yet. Run: multiplayer-hub invite --admin`);
      } else {
        for (const member of team.members) out(`${member.id}\t${member.name}\t${member.role}`);
      }
      return 0;
    }
    case "role": {
      const [id, role] = rest;
      if (id === undefined || (role !== "admin" && role !== "member")) {
        process.stderr.write(`role needs a member id and admin or member\n${USAGE}\n`);
        return 1;
      }
      const member = await setMemberRole(store, values.team, id, role);
      out(`${member.name} is now ${role === "admin" ? "an admin" : "a member"}.`);
      return 0;
    }
    case "remove": {
      const id = rest[0];
      if (id === undefined) {
        process.stderr.write(`remove needs a member id\n${USAGE}\n`);
        return 1;
      }
      const removed = await removeMember(store, id, values.team);
      out(removed ? `Removed ${id}.` : `No member ${id}.`);
      return removed ? 0 : 1;
    }
    case "add-member": {
      const name = rest.join(" ").trim();
      if (name === "") {
        process.stderr.write(`add-member needs a name\n${USAGE}\n`);
        return 1;
      }
      const { team, member, token, reissued } = await addMember(store, name, {
        team: values.team,
        teamName: "team",
        role: values.admin === true ? "admin" : undefined,
        reissue: values.reissue === true,
      });
      out(
        values.json === true
          ? JSON.stringify({ team: { id: team.id, name: team.name }, member: { id: member.id, name: member.name, role: member.role }, token, reissued })
          : `${reissued ? "New token for" : "Added"} ${member.name} (${member.id}) in ${team.name}.\nToken: ${token}\n  bb multiplayer join ${url()} --token-stdin`,
      );
      return 0;
    }
    default:
      process.stderr.write(`Unknown command ${command}\n${USAGE}\n`);
      return 1;
  }
}

function log(level: string, message: string, data?: Record<string, unknown>): void {
  process.stderr.write(
    `${JSON.stringify({ time: new Date().toISOString(), level, message, ...data })}\n`,
  );
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exit(code);
  },
  (error: unknown) => {
    const known = error instanceof Error && "code" in error && typeof (error as { code: unknown }).code === "string";
    process.stderr.write(`${known ? (error as Error).message : error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  },
);
