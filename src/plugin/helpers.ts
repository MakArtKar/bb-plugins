// The hidden threads the user's agent answers teammates' threads in.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isNotFound } from "../mirror/host.ts";
import type { EventsReader } from "../share/feed.ts";
import type { AgentThreads } from "../turns/writer.ts";

/** bb's project for threads without one: each gets an empty folder of its own. */
const PERSONAL_PROJECT = "proj_personal";

export function createAgentThreads(bb: BbPluginApi, settings: () => { agentProvider: string; agentModel: string }): AgentThreads {
  const { sdk } = bb;
  return {
    async spawn({ input, title, metadata }) {
      const { agentProvider, agentModel } = settings();
      const thread = await sdk.threads.spawn({
        projectId: PERSONAL_PROJECT,
        environment: { type: "project-default" },
        ...(agentProvider === "" ? {} : { providerId: agentProvider }),
        ...(agentModel === "" ? {} : { model: agentModel }),
        title,
        input,
        visibility: "hidden",
        pluginMetadata: metadata,
      });
      return thread.id;
    },
    async send(threadId, input) {
      await sdk.threads.send({ threadId, mode: "queue-if-active", input });
    },
    async stop(threadId) {
      await sdk.threads.stop({ threadId });
    },
    async exists(threadId) {
      try {
        const thread = await sdk.threads.get({ threadId });
        return thread.deletedAt === null && thread.archivedAt === null;
      } catch (error) {
        if (isNotFound(error)) return false;
        throw error;
      }
    },
    events: sdk.threads.events as unknown as EventsReader,
  };
}
