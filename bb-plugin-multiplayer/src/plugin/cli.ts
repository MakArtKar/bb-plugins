// bb multiplayer ...

import { PluginCliError, cliCommand, defineCli } from "@get-bb/plugin-sdk";
import { visibilitySchema, type Visibility } from "../shared/wire.ts";
import { transcriptText } from "../turns/transcript.ts";
import type { Actions } from "./actions.ts";
import type { MultiplayerStatus, Relay, TeamStatus } from "./relay.ts";
import type { InviteView, TeamActions, TeamView } from "./team-actions.ts";

const DEFAULT_READ_CHARS = 20_000;
const json = { type: "boolean", description: "Print JSON" } as const;

function print(asJson: boolean, value: unknown, text: string, exitCode = 0): { exitCode: number; stdout: string } {
  return { exitCode, stdout: `${asJson ? JSON.stringify(value, null, 2) : text}\n` };
}

async function attempt<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof PluginCliError) throw error;
    const { code } = error as { code?: unknown };
    throw new PluginCliError(error instanceof Error ? error.message : String(error), { code: typeof code === "string" ? code : "failed" });
  }
}

export function teamText(status: TeamStatus): string {
  const title = `${status.teamName || "Team"}${status.isDefault ? " (new threads go here)" : ""}${status.role === "admin" ? ", you are an admin" : ""}`;
  const lines = [title, `  Hub: ${status.hubUrl} (${status.state}${status.detail === null ? "" : `: ${status.detail}`})`];
  if (status.me !== null) lines.push(`  You: ${status.me.name}`);
  const others = status.members.filter((member) => member.id !== status.me?.id);
  for (const member of others) lines.push(`  ${member.online ? "●" : "○"} ${member.name}${member.role === "admin" ? " (admin)" : ""}${member.online ? "" : " (offline)"}`);
  if (status.state === "connected" && others.length === 0) lines.push("  Nobody else is in the team yet.");
  return lines.join("\n");
}

export function statusText(status: MultiplayerStatus): string {
  if (status.teams.length === 0) return "Not in a team. Join one with an invite code: bb multiplayer join <code> --name <your name>";
  return [...(status.paused ? ["Paused: not connected to any team. Resume: bb multiplayer resume", ""] : []), ...status.teams.map(teamText)].join("\n\n");
}

function inviteText(invite: InviteView): string {
  const until = new Date(invite.expiresAt).toISOString().slice(0, 16).replace("T", " ");
  return `${invite.id}  ${invite.role}  until ${until}${invite.note === null ? "" : `  ${invite.note}`}${invite.code === null ? "" : `\n  ${invite.code}`}`;
}

function teamViewText(view: TeamView): string {
  const invites = view.invites.length === 0 ? ["No open invites."] : view.invites.map(inviteText);
  return [teamText(view.team), "", ...invites].join("\n");
}

function memberId(relay: Relay, team: string, ref: string): string {
  const members = relay.status().teams.find((candidate) => candidate.key === team)?.members ?? [];
  const wanted = ref.trim().toLowerCase();
  return members.find((member) => member.id === wanted || member.name.toLowerCase() === wanted)?.id ?? wanted;
}

export function createCli(options: { relay: Relay; actions: Actions; teams: TeamActions }) {
  const { relay, actions, teams } = options;
  const team = { name: "team", description: "The team's name (or id)", required: true } as const;

  const threadId = (given: unknown, fromContext: string | undefined): string => {
    const id = typeof given === "string" ? given : fromContext;
    if (id === undefined) throw new PluginCliError("Which thread?", { code: "thread_required", hint: "Give a thread id, or run this inside a thread." });
    return id;
  };

  return defineCli({
    name: "multiplayer",
    summary: "See teammates' bb threads and write in them",
    description:
      "Teammates' shared threads appear in your sidebar, in a project per teammate. In public threads you can write; your own agent answers. `bb multiplayer share` sets who sees a thread of yours.",
    commands: {
      status: cliCommand({
        summary: "Show the team and who is online",
        options: { json },
        run: ({ options }) => print(options.json, relay.status(), statusText(relay.status())),
      }),
      join: cliCommand({
        summary: "Join a team with an invite code (or a hub address and a member token)",
        positionals: [{ name: "code", description: "The invite code (mp1.…), or a hub address with --token", required: true }],
        options: {
          name: { type: "string", description: "Your name in the team" },
          token: { type: "string", stdin: true, description: "A member token from the hub's command line (or --token-stdin)" },
          json,
        },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const given = String(positionals.code);
            let status: TeamStatus;
            if (options.token !== undefined) status = await teams.joinToken(given, options.token);
            else if (options.name === undefined) throw new PluginCliError("Say your name in the team", { code: "name_required", hint: "Add --name <your name>." });
            else status = await teams.joinCode(given, options.name);
            return print(options.json, status, teamText(status), status.state === "connected" ? 0 : 1);
          }),
      }),
      leave: cliCommand({
        summary: "Leave a team; copies of its threads stay",
        positionals: [team],
        options: { force: { type: "boolean", description: "Forget the team here even when its hub cannot be told" }, json },
        run: ({ positionals, options }) =>
          attempt(async () => print(options.json, await teams.leave(teams.resolve(String(positionals.team)), options.force === true), "You left the team.")),
      }),
      delete: cliCommand({
        summary: "Delete a team for everyone (admins); copies of its threads stay",
        positionals: [team],
        options: { json },
        run: ({ positionals, options }) =>
          attempt(async () => print(options.json, await teams.deleteTeam(teams.resolve(String(positionals.team))), "The team is deleted.")),
      }),
      create: cliCommand({
        summary: "Make a new team with you as its admin",
        positionals: [{ name: "name", description: "The team's name", required: true }],
        options: {
          as: { type: "string", required: true, description: "Your name in the team" },
          machine: { type: "string", description: "Run its hub on this machine of yours (a name from `bb machine list`) instead of this computer" },
          on: { type: "string", description: "Make it on the hub of a team you own instead" },
          json,
        },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const where = options.on !== undefined
              ? ({ kind: "hub", team: teams.resolve(options.on) } as const)
              : options.machine !== undefined
                ? ({ kind: "machine", hostId: options.machine } as const)
                : ({ kind: "here" } as const);
            const status = await teams.createTeam(where, String(positionals.name), options.as);
            return print(options.json, status, `${teamText(status)}\n\nInvite people: bb multiplayer invite "${status.teamName}"`);
          }),
      }),
      team: cliCommand({
        summary: "Show a team, with its open invites when you are an admin",
        positionals: [team],
        options: { json },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const view = await teams.details(teams.resolve(String(positionals.team)));
            return print(options.json, view, teamViewText(view));
          }),
      }),
      invite: cliCommand({
        summary: "Make an invite code for one person (admins; it works for 7 days)",
        positionals: [team],
        options: { admin: { type: "boolean", description: "They join as an admin" }, note: { type: "string", description: "Who it is for" }, json },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const invite = await teams.invite(teams.resolve(String(positionals.team)), options.admin === true ? "admin" : "member", options.note);
            return print(options.json, invite, `${invite.code ?? ""}\n\nThey paste it in bb: Settings > Multiplayer > Join a team (or bb multiplayer join <code> --name <their name>).`);
          }),
      }),
      revoke: cliCommand({
        summary: "Withdraw an invite before it is used",
        positionals: [team, { name: "invite", description: "The invite id from `bb multiplayer team`", required: true }],
        options: { json },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const view = await teams.revokeInvite(teams.resolve(String(positionals.team)), String(positionals.invite));
            return print(options.json, view, teamViewText(view));
          }),
      }),
      remove: cliCommand({
        summary: "Remove someone from a team (admins)",
        positionals: [team, { name: "member", description: "Their member id or name", required: true }],
        options: { json },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const key = teams.resolve(String(positionals.team));
            const view = await teams.removeMember(key, memberId(relay, key, String(positionals.member)));
            return print(options.json, view, teamViewText(view));
          }),
      }),
      role: cliCommand({
        summary: "Make someone an admin, or a member again (admins)",
        positionals: [team, { name: "member", description: "Their member id or name", required: true }, { name: "role", description: "admin or member", required: true }],
        options: { json },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const role = String(positionals.role);
            if (role !== "admin" && role !== "member") throw new PluginCliError("The role is admin or member", { code: "bad_role" });
            const key = teams.resolve(String(positionals.team));
            const view = await teams.setRole(key, memberId(relay, key, String(positionals.member)), role);
            return print(options.json, view, teamViewText(view));
          }),
      }),
      default: cliCommand({
        summary: "Share new threads with this team",
        positionals: [team],
        options: { json },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const status = await teams.setDefault(teams.resolve(String(positionals.team)));
            return print(options.json, status, statusText(status));
          }),
      }),
      pause: cliCommand({
        summary: "Disconnect from every team until you resume",
        options: { json },
        run: ({ options }) => attempt(async () => print(options.json, await teams.pause(true), "Paused. Teammates see you offline.")),
      }),
      resume: cliCommand({
        summary: "Connect to your teams again",
        options: { json },
        run: ({ options }) => attempt(async () => print(options.json, await teams.pause(false), "Connecting to your teams again.")),
      }),
      threads: cliCommand({
        summary: "List the threads teammates share",
        options: { member: { type: "string", description: "Only this teammate" }, json },
        run: ({ options }) =>
          attempt(async () => {
            const wanted = options.member?.toLowerCase();
            const threads = (await actions.teammateThreads()).filter(
              (entry) => wanted === undefined || entry.memberId.endsWith(`:${wanted}`) || entry.member.toLowerCase() === wanted,
            );
            const several = new Set(threads.map((entry) => entry.team)).size > 1;
            const lines = threads.map(({ member, team: teamName, thread, copyId }) =>
              [several ? `${member} (${teamName ?? "team"})` : member, copyId ?? thread.id, thread.visibility === "public" ? "public" : "read-only", thread.title ?? "Untitled thread"].join("  "),
            );
            return print(options.json, threads, lines.length === 0 ? "Teammates share no threads." : lines.join("\n"));
          }),
      }),
      read: cliCommand({
        summary: "Print a teammate's thread as text",
        positionals: [{ name: "thread", description: "The thread id from `bb multiplayer threads`", required: true }],
        options: {
          chars: { type: "integer", min: 500, max: 400_000, description: `How much of the end to print (default ${DEFAULT_READ_CHARS} characters)` },
          json,
        },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const mirror = actions.find(String(positionals.thread));
            if (mirror === null) throw new PluginCliError("No such thread among teammates' threads", { code: "not_found", hint: "Run `bb multiplayer threads`." });
            const past = await actions.read(mirror, options.chars ?? DEFAULT_READ_CHARS);
            const text = transcriptText(past.turns, (turn) => past.name(turn.turnId));
            return print(options.json, { thread: mirror.thread, turns: past.turns, cut: past.cut }, `${past.cut ? "[earlier messages left out]\n\n" : ""}${text === "" ? "(empty)" : text}`);
          }),
      }),
      share: cliCommand({
        summary: "Show or set who sees a thread of yours",
        positionals: [
          { name: "visibility", description: "hidden, read-only or public; leave out to see the current one" },
          { name: "thread", description: "Your thread's id; inside a thread, that thread" },
        ],
        options: { team: { type: "string", description: "Set it for this team only (when you are in several); otherwise for the teams that see it now" }, json },
        run: ({ positionals, options }, ctx) =>
          attempt(async () => {
            // `share <thread>` shows that thread's visibility.
            const onlyThread = positionals.thread === undefined && String(positionals.visibility).startsWith("thr_");
            const visibility = onlyThread ? undefined : positionals.visibility;
            const id = threadId(onlyThread ? positionals.visibility : positionals.thread, ctx.threadId);
            if (visibility !== undefined) {
              const wanted = visibilitySchema.safeParse(visibility);
              if (!wanted.success) throw new PluginCliError(`Unknown visibility ${String(visibility)}`, { code: "bad_visibility", hint: "Use hidden, read-only or public." });
              await relay.setVisibility(id, wanted.data satisfies Visibility, options.team === undefined ? undefined : teams.resolve(options.team));
            }
            const info = await actions.threadInfo(id);
            const note = info.writeBlocked === null ? "" : `\nTeammates cannot write in it: ${info.writeBlocked}.`;
            const each = info.teams.length > 1 ? info.teams.map((team) => `${team.name}: ${team.visibility}`).join("\n") : info.visibility;
            return print(options.json, info, `${each}${note}`);
          }),
      }),
      sync: cliCommand({
        summary: "Read every teammate's thread again",
        options: { json },
        run: ({ options }) =>
          attempt(async () => {
            await actions.sync();
            return print(options.json, { ok: true }, "Done.");
          }),
      }),
    },
  });
}
