// bb multiplayer ...

import { PluginCliError, cliCommand, defineCli } from "@get-bb/plugin-sdk";
import { visibilitySchema, type Visibility } from "../shared/wire.ts";
import { transcriptText } from "../turns/transcript.ts";
import type { Actions } from "./actions.ts";
import type { Relay, TeamStatus } from "./relay.ts";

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

export function statusText(status: TeamStatus): string {
  if (status.state === "off") return "Not in a team. Join one: bb multiplayer join <hub address> --token <token>";
  const lines = [`Hub: ${status.hubUrl ?? ""} (${status.state}${status.detail === null ? "" : `: ${status.detail}`})`];
  if (status.me !== null) lines.push(`You: ${status.me.name}`);
  const others = status.members.filter((member) => member.id !== status.me?.id);
  for (const member of others) lines.push(`${member.online ? "●" : "○"} ${member.name}${member.online ? "" : " (offline)"}`);
  if (status.state === "connected" && others.length === 0) lines.push("Nobody else is in the team yet.");
  return lines.join("\n");
}

export function createCli(options: { relay: Relay; actions: Actions }) {
  const { relay, actions } = options;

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
        summary: "Join a team",
        positionals: [{ name: "hub", description: "The hub address, for example wss://team.example.com", required: true }],
        options: {
          token: { type: "string", required: true, stdin: true, description: "Your token (or --token-stdin)" },
          json,
        },
        run: ({ positionals, options }) =>
          attempt(async () => {
            const status = await actions.join(String(positionals.hub), options.token);
            return print(options.json, status, statusText(status), status.state === "connected" ? 0 : 1);
          }),
      }),
      leave: cliCommand({
        summary: "Leave the team; copies of teammates' threads stay",
        options: { json },
        run: ({ options }) => attempt(async () => print(options.json, await actions.leave(), "You left the team.")),
      }),
      threads: cliCommand({
        summary: "List the threads teammates share",
        options: { member: { type: "string", description: "Only this teammate" }, json },
        run: ({ options }) =>
          attempt(async () => {
            const wanted = options.member?.toLowerCase();
            const threads = (await actions.teammateThreads()).filter(
              (entry) => wanted === undefined || entry.memberId === wanted || entry.member.toLowerCase() === wanted,
            );
            const lines = threads.map(({ member, thread, copyId }) =>
              [member, copyId ?? thread.id, thread.visibility === "public" ? "public" : "read-only", thread.title ?? "Untitled thread"].join("  "),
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
        options: { json },
        run: ({ positionals, options }, ctx) =>
          attempt(async () => {
            // `share <thread>` shows that thread's visibility.
            const onlyThread = positionals.thread === undefined && String(positionals.visibility).startsWith("thr_");
            const visibility = onlyThread ? undefined : positionals.visibility;
            const id = threadId(onlyThread ? positionals.visibility : positionals.thread, ctx.threadId);
            if (visibility !== undefined) {
              const wanted = visibilitySchema.safeParse(visibility);
              if (!wanted.success) throw new PluginCliError(`Unknown visibility ${String(visibility)}`, { code: "bad_visibility", hint: "Use hidden, read-only or public." });
              await relay.setVisibility(id, wanted.data satisfies Visibility);
            }
            const info = await actions.threadInfo(id);
            const note = info.writeBlocked === null ? "" : `\nTeammates cannot write in it: ${info.writeBlocked}.`;
            return print(options.json, info, `${info.visibility}${note}`);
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
