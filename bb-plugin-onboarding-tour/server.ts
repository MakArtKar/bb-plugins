// bb-plugin-onboarding-tour — server part.
//
// Keeps one "seen" record per person in plugin KV, so the tour starts by
// itself once for each person, places the tour button after the account item
// on install, and adds `bb onboarding-tour status|reset`.
import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { placeAfterAccount } from "./lib/footer";
import { seenKey } from "./lib/seen";
import { TOUR_BUTTON_ACTION_ID } from "./lib/steps";

export const rpcContract = defineRpcContract({
  /** Whether the person this request acts for has seen the tour. */
  state: {
    input: z.null(),
    output: z.object({ personId: z.string().nullable(), seen: z.boolean(), autoStart: z.boolean() }),
  },
  /** Remember that this person has seen the tour (or started it). */
  mark_seen: {
    input: z.null(),
    output: z.object({ personId: z.string().nullable() }),
  },
});

interface SeenRecord {
  at: string;
  name: string | null;
}

interface PersonLike {
  id: string;
  displayName?: string;
}

/**
 * The person a call acts for. `experimental_people` is part of the
 * multiplayer bb; on other servers, and for calls without a person, null.
 */
function currentPerson(bb: BbPluginApi): PersonLike | null {
  const people = (bb as unknown as { experimental_people?: { current(): PersonLike | null } }).experimental_people;
  try {
    return people?.current() ?? null;
  } catch {
    return null;
  }
}

function footerKey(pluginId: string): string {
  return `plugin:${encodeURIComponent(pluginId)}/${encodeURIComponent(TOUR_BUTTON_ACTION_ID)}`;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    autoStart: {
      type: "boolean",
      label: "Start the tour by itself on each person's first visit",
      default: true,
    },
  });

  const kv = bb.storage.kv;

  bb.rpc.register(rpcContract, {
    async state() {
      const [{ autoStart }, person] = [await settings.get(), currentPerson(bb)];
      if (person === null) return { personId: null, seen: false, autoStart };
      const record = await kv.get<SeenRecord>(seenKey(person.id));
      return { personId: person.id, seen: record !== undefined, autoStart };
    },
    async mark_seen() {
      const person = currentPerson(bb);
      if (person === null) return { personId: null };
      const record: SeenRecord = { at: new Date().toISOString(), name: person.displayName ?? null };
      await kv.set(seenKey(person.id), record);
      return { personId: person.id };
    },
  });

  // Put the button right after the account item, once, on install.
  bb.onInstall(async () => {
    const system = bb.sdk.system.uiPreferences;
    const { preferences } = await system.list();
    const order = preferences["sidebar.footerOrder"];
    const hidden = preferences["sidebar.hiddenFooterItems"];
    const next = placeAfterAccount(order.value, hidden.value, footerKey(bb.pluginId));
    if (next === null) return;
    await system.set({ key: "sidebar.footerOrder", value: next, expectedRevision: order.revision });
    bb.log.info(`placed the tour button after the account item: ${next.join(", ")}`);
  });

  const json = { json: { type: "boolean", description: "Print JSON" } } as const;

  async function seenList() {
    const keys = await kv.list("seen:");
    const rows: Array<{ personId: string; at: string | null; name: string | null }> = [];
    for (const key of keys) {
      const record = await kv.get<SeenRecord>(key);
      rows.push({ personId: key.slice("seen:".length), at: record?.at ?? null, name: record?.name ?? null });
    }
    return rows;
  }

  bb.cli.register(
    defineCli({
      name: "onboarding-tour",
      summary: "Show who has seen the onboarding tour, or let a person see it again",
      description:
        "The tour starts by itself once for each person. `reset` forgets that a person saw it, so it starts again on their next visit. The tour button in the sidebar footer replays it any time.",
      commands: {
        status: cliCommand({
          summary: "List the people who have seen the tour",
          options: json,
          async run({ options }) {
            const rows = await seenList();
            const { autoStart } = await settings.get();
            if (options.json) return { exitCode: 0, stdout: JSON.stringify({ autoStart, seen: rows }, null, 2) };
            const lines = rows.map((row) => `${row.personId}${row.name ? ` (${row.name})` : ""}: seen ${row.at ?? "?"}`);
            return {
              exitCode: 0,
              stdout: [`Auto start: ${autoStart ? "on" : "off"}`, rows.length ? lines.join("\n") : "Nobody has seen the tour yet."].join("\n"),
            };
          },
        }),
        reset: cliCommand({
          summary: "Forget that a person saw the tour (default: you), so it starts again on their next visit",
          options: {
            person: { type: "string", description: "Person id (per_...)" },
            all: { type: "boolean", description: "Everyone" },
            ...json,
          },
          async run({ options }) {
            let ids: string[];
            if (options.all) ids = (await seenList()).map((row) => row.personId);
            else {
              const id = options.person ?? currentPerson(bb)?.id ?? null;
              if (!id) {
                throw new PluginCliError("No person: pass --person <id> or --all.", { code: "no_person" });
              }
              ids = [id];
            }
            for (const id of ids) await kv.delete(seenKey(id));
            if (options.json) return { exitCode: 0, stdout: JSON.stringify({ reset: ids }) };
            return {
              exitCode: 0,
              stdout: ids.length ? `The tour will start again for: ${ids.join(", ")}` : "Nobody had seen the tour.",
            };
          },
        }),
      },
    }),
  );
}
