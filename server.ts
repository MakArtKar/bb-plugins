// Multiplayer: teammates' threads in this bb, and this bb's threads for them.
//
// This file registers everything with bb. The work is in src/plugin/relay.ts
// (docs/ARCHITECTURE.md has the map).

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MIRROR_MODEL } from "./src/bridge/mirror-bridge.ts";
import { Actions } from "./src/plugin/actions.ts";
import { createCli } from "./src/plugin/cli.ts";
import { MIGRATIONS, type SqlDatabase } from "./src/plugin/db.ts";
import { registerGate } from "./src/plugin/gate.ts";
import { Relay, type RelaySettings } from "./src/plugin/relay.ts";
import { CHANGED_CHANNEL, rpcContract } from "./src/shared/rpc.ts";
import { MIRROR_FETCH_TOOL, MIRROR_PROVIDER_ID, PLUGIN_ID, mirrorFetchParamsSchema, visibilitySchema } from "./src/shared/wire.ts";

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    hubUrl: {
      type: "string",
      label: "Hub address",
      description: "Your team's hub, for example wss://team.example.com.",
      default: "",
    },
    token: { type: "string", label: "Token", description: "The token you got from the person who runs the hub.", secret: true },
    defaultVisibility: {
      type: "select",
      label: "New threads",
      description: "Who sees threads you start after joining. Change it for one thread with the button at the top of the thread.",
      options: ["public", "read-only", "hidden"],
      experimental_optionLabels: { public: "Public: teammates read and write", "read-only": "Read-only: teammates read", hidden: "Hidden: only you" },
      default: "public",
    },
    agentProvider: {
      type: "string",
      label: "Your agent in teammates' threads",
      description: "The provider id, for example claude-code or codex. Empty uses bb's default.",
      default: "",
    },
    agentModel: { type: "string", label: "Its model", description: "The model id. Empty uses the provider's default.", default: "" },
  });
  const read = async (): Promise<RelaySettings> => {
    const values = await settings.get();
    return {
      hubUrl: values.hubUrl.trim(),
      token: (values.token ?? "").trim(),
      defaultVisibility: visibilitySchema.catch("public").parse(values.defaultVisibility),
      agentProvider: values.agentProvider.trim(),
      agentModel: values.agentModel.trim(),
    };
  };
  let current = await read();

  const database = bb.storage.database();
  bb.storage.migrate(database, [...MIGRATIONS]);

  const relay = new Relay({
    bb,
    db: database as unknown as SqlDatabase,
    settings: () => current,
    onStatus: () => bb.realtime.publish(CHANGED_CHANNEL, {}),
  });
  const apply = async (): Promise<void> => {
    const before = current;
    current = await read();
    await relay.connect();
    if (before.defaultVisibility !== current.defaultVisibility) relay.sharingChanged();
  };
  settings.onChange(() => void apply().catch((error: unknown) => bb.log.warn(`could not apply the settings: ${String(error)}`)));

  const actions = new Actions({
    bb,
    relay,
    configure: async (values) => {
      await settings.experimental_set(values);
      current = await read();
    },
  });

  // ---- the mirror agent ------------------------------------------------------------

  bb.providers.register({
    id: MIRROR_PROVIDER_ID,
    displayName: "Teammate",
    icon: "multiplayer/users",
    strings: {
      signInHint: "Nothing to sign in to: these threads show a teammate's thread.",
      expiredHint: "Nothing to sign in to.",
      brandPrefix: "Teammate ",
      installUrl: "https://github.com/MakArtKar/bb-plugin-multiplayer",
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

  bb.background.service("relay", { start: (signal) => relay.run(signal) });

  // ---- the app and the command line ---------------------------------------------------

  bb.rpc.register(rpcContract, {
    status: () => relay.status(),
    join: ({ hubUrl, token }) => actions.join(hubUrl, token),
    leave: () => actions.leave(),
    thread: ({ threadId }) => actions.threadInfo(threadId),
    setVisibility: async ({ threadId, visibility }) => {
      await relay.setVisibility(threadId, visibility);
      bb.realtime.publish(CHANGED_CHANNEL, {});
      return actions.threadInfo(threadId);
    },
    authors: ({ threadId }) => actions.authors(threadId),
  });
  bb.cli.register(createCli({ relay, actions }));
}
