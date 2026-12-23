// Multiplayer: teammates' threads in this bb, and this bb's threads for them.
//
// This file registers everything with bb. The work is in src/plugin/relay.ts
// (docs/ARCHITECTURE.md has the map).

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MIRROR_MODEL } from "./src/bridge/mirror-bridge.ts";
import { normalizeHubUrl } from "./hub/client.ts";
import { Actions } from "./src/plugin/actions.ts";
import { createCli } from "./src/plugin/cli.ts";
import { MIGRATIONS, adoptLegacyPeers, type SqlDatabase } from "./src/plugin/db.ts";
import { registerGate } from "./src/plugin/gate.ts";
import { Hosting, SERVER_COMMAND } from "./src/plugin/hosting.ts";
import { Relay, type RelaySettings } from "./src/plugin/relay.ts";
import { TeamActions } from "./src/plugin/team-actions.ts";
import { TeamBook } from "./src/plugin/teams.ts";
import { CHANGED_CHANNEL, rpcContract } from "./src/shared/rpc.ts";
import { MIRROR_FETCH_TOOL, MIRROR_PROVIDER_ID, PLUGIN_ID, mirrorFetchParamsSchema, visibilitySchema } from "./src/shared/wire.ts";

/** The first plugin kept one hub address and token in its settings; teams moved to the plugin's storage. */
const LEGACY_SETTINGS = {
  hubUrl: { type: "string", label: "Hub address (moved to Teams)", description: "Read once and moved to the Teams list.", default: "" },
  token: { type: "string", label: "Token (moved to Teams)", description: "Read once and moved to the Teams list.", secret: true },
} as const;
const LEGACY_MOVED = "legacy-settings-moved";
/**
 * New threads were public by default before; now they are hidden. Threads
 * shared only by that old default are kept shared once, then this is set.
 */
const DEFAULT_HIDDEN = "default-hidden";

export default async function plugin(bb: BbPluginApi) {
  const book = new TeamBook(bb.storage.kv);
  await book.load();
  const legacyMoved = (await bb.storage.kv.get<boolean>(LEGACY_MOVED)) === true;
  const defaultHidden = (await bb.storage.kv.get<boolean>(DEFAULT_HIDDEN)) === true;
  const settings = bb.settings.define({
    ...(legacyMoved ? {} : LEGACY_SETTINGS),
    defaultVisibility: {
      type: "select",
      label: "New threads",
      description: "Who sees threads you start after joining a team. Change it for one thread with the button at the top of the thread.",
      options: ["public", "read-only", "hidden"],
      experimental_optionLabels: { public: "Public: teammates read and write", "read-only": "Read-only: teammates read", hidden: "Hidden: only you" },
      // Without a default until the old one is dealt with, so that a value nobody chose reads as none.
      ...(defaultHidden ? { default: "hidden" } : {}),
    },
    agentProvider: {
      type: "string",
      label: "Your agent in teammates' threads",
      description: "The provider id, for example claude-code or codex. Empty uses bb's default.",
      default: "",
    },
    agentModel: { type: "string", label: "Its model", description: "The model id. Empty uses the provider's default.", default: "" },
  });
  // Nobody chose who sees new threads, so the old default (public) held until now.
  let oldDefault = !defaultHidden && (await settings.get()).defaultVisibility === undefined;
  const read = async (): Promise<RelaySettings> => {
    const values = await settings.get();
    return {
      defaultVisibility: visibilitySchema.catch(oldDefault ? "public" : "hidden").parse(values.defaultVisibility),
      agentProvider: values.agentProvider.trim(),
      agentModel: values.agentModel.trim(),
    };
  };
  let current = await read();

  const database = bb.storage.database();
  bb.storage.migrate(database, [...MIGRATIONS]);
  const db = database as unknown as SqlDatabase;

  if (!legacyMoved) {
    // Move the one team of the settings into the list of teams, once.
    const legacy = (await settings.get()) as { hubUrl?: string; token?: string };
    const hubUrl = legacy.hubUrl?.trim() ?? "";
    const token = legacy.token?.trim() ?? "";
    if (hubUrl !== "" && token !== "" && !book.list().some((entry) => entry.token === token)) {
      const joinedAt = (await bb.storage.kv.get<number>("joined-at")) ?? Date.now();
      const entry = await book.add({ hubUrl: normalizeHubUrl(hubUrl), token, teamId: null, teamName: "", memberId: null, memberName: "", role: "member", owner: false, joinedAt, hosted: null });
      adoptLegacyPeers(db, entry.key);
      bb.log.info(`moved the hub from the settings into the teams list as ${entry.key}`);
    }
    await (settings as unknown as { experimental_set(values: Record<string, null>): Promise<unknown> }).experimental_set({ hubUrl: null, token: null }).catch(() => undefined);
    await bb.storage.kv.set(LEGACY_MOVED, true);
  }

  // Hubs this bb runs for teams made here or on its machines.
  const hosting = new Hosting({ bb, book });
  hosting.registerRoutes();

  const relay = new Relay({
    bb,
    db,
    book,
    settings: () => current,
    onStatus: () => bb.realtime.publish(CHANGED_CHANNEL, {}),
    localUrl: (entry) => hosting.localUrl(entry),
  });
  const apply = async (): Promise<void> => {
    const before = current;
    current = await read();
    if (before.defaultVisibility !== current.defaultVisibility) relay.sharingChanged();
  };
  settings.onChange(() => void apply().catch((error: unknown) => bb.log.warn(`could not apply the settings: ${String(error)}`)));

  const actions = new Actions({ bb, relay });
  const teams = new TeamActions({ bb, relay, hosting });

  // ---- the mirror agent ------------------------------------------------------------

  bb.providers.register({
    id: MIRROR_PROVIDER_ID,
    displayName: "Teammate",
    icon: "multiplayer/users",
    strings: {
      signInHint: "Nothing to sign in to: these threads show a teammate's thread.",
      expiredHint: "Nothing to sign in to.",
      brandPrefix: "Teammate ",
      installUrl: "https://github.com/MakArtKar/bb-plugins/tree/main/bb-plugin-multiplayer",
    },
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["full"],
      reasoningLevels: ["medium"],
    },
    composerActions: [],
    completedTurnDisplay: "collapse",
    models: { scope: "host", fallback: [{ ...MIRROR_MODEL, supportedReasoningEfforts: [...MIRROR_MODEL.supportedReasoningEfforts] }] },
    // Items get the namespaced kind (FOREIGN_EXTENSION_KIND).
    extensionKinds: { foreign: { item: z.object({ sourceKind: z.string(), payload: z.unknown(), truncated: z.boolean().optional() }) } },
  });
  // Its data channel. The configure() below keeps it out of every agent's tools.
  bb.agents.registerTool({
    name: MIRROR_FETCH_TOOL,
    description: "Internal to the multiplayer plugin. Not for agents.",
    parameters: mirrorFetchParamsSchema,
    execute: async (params, ctx) => JSON.stringify(await relay.engine.fetch(params, ctx.threadId)),
  });
  bb.agents.configure(() => ({ tools: [], skills: [PLUGIN_ID] }));

  // ---- messages, threads -----------------------------------------------------------

  registerGate(bb, relay);
  bb.events.on("thread.created", ({ thread }) => relay.announce(thread.id));
  bb.events.on("thread.archived", ({ thread }) => relay.threadArchived(thread));
  bb.events.on("thread.unarchived", ({ thread }) => relay.threadUnarchived(thread));
  bb.events.on("thread.deleted", ({ thread }) => relay.threadDeleted(thread));
  bb.events.on("thread.idle", ({ thread }) => relay.threadStopped(thread));
  bb.events.on("thread.failed", ({ thread, error }) => {
    relay.writer.agentFailed(thread.id, error);
    relay.threadStopped(thread);
  });

  bb.events.on("interaction.pending", ({ thread, interaction }) => relay.asked(thread.id, interaction));

  bb.background.service("hubs", {
    start: async (signal) => {
      await hosting.start();
      // Teams on the hub here switch to loopback now that it runs.
      await relay.connect();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      await hosting.stop();
    },
  });
  bb.background.service("relay", {
    start: async (signal) => {
      if (!defaultHidden) {
        if (oldDefault) {
          const kept = await relay.sharing.keepDefault("public");
          if (kept > 0) bb.log.info(`new threads are hidden by default now; ${kept} threads shared by the old default stay shared`);
        }
        await bb.storage.kv.set(DEFAULT_HIDDEN, true);
        oldDefault = false;
        await apply();
      }
      await relay.run(signal);
    },
  });

  // ---- the app and the command line ---------------------------------------------------

  bb.rpc.register(rpcContract, {
    status: () => relay.status(),
    joinCode: ({ code, name }) => teams.joinCode(code, name),
    joinToken: ({ hubUrl, token }) => teams.joinToken(hubUrl, token),
    leave: ({ team, force }) => teams.leave(team, force === true),
    deleteTeam: ({ team }) => teams.deleteTeam(team),
    team: ({ team }) => teams.details(team),
    invite: ({ team, role, note }) => teams.invite(team, role, note),
    revokeInvite: ({ team, id }) => teams.revokeInvite(team, id),
    removeMember: ({ team, id }) => teams.removeMember(team, id),
    setRole: ({ team, id, role }) => teams.setRole(team, id, role),
    renameTeam: ({ team, name }) => teams.rename(team, name),
    setDefaultTeam: ({ team }) => teams.setDefault(team),
    pause: ({ paused }) => teams.pause(paused),
    hostOptions: async () => ({ here: hosting.hereOption(), machines: await hosting.machines(), serverCommand: SERVER_COMMAND }),
    createTeam: ({ teamName, myName, where }) => teams.createTeam(where, teamName, myName),
    thread: ({ threadId }) => actions.threadInfo(threadId),
    setVisibility: async ({ threadId, visibility, team }) => {
      await relay.setVisibility(threadId, visibility, team);
      bb.realtime.publish(CHANGED_CHANNEL, {});
      return actions.threadInfo(threadId);
    },
    authors: ({ threadId }) => actions.authors(threadId),
  });
  bb.cli.register(createCli({ relay, actions, teams }));
}
