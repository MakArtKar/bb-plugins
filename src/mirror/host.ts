// What the mirror engine does in this bb: a project per teammate, a thread per
// copy.

import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { MIRROR_MODEL_ID, MIRROR_PROVIDER_ID, PLUGIN_ID, replayMarker } from "../shared/wire.ts";
import type { MirrorStore } from "./store.ts";

export interface MirrorHost {
  projectFor(member: { id: string; name: string; teamName: string | null }): Promise<string>;
  spawn(args: { projectId: string; title: string; message: MirrorMessage; metadata: { member: string; source: string } }): Promise<string>;
  send(threadId: string, message: MirrorMessage): Promise<void>;
  rename(threadId: string, title: string): Promise<void>;
  archive(threadId: string): Promise<void>;
  unarchive(threadId: string): Promise<void>;
  remove(threadId: string): Promise<void>;
  state(threadId: string): Promise<"missing" | "archived" | "idle" | "active">;
}

export interface MirrorMessage {
  /** What the turn's writer typed; empty for a turn nobody opened with a message. */
  text: string;
  replayId: string;
  by: string;
}

type TextPart = { type: "text"; text: string; mentions: []; visibility?: "agent-only" };

function toInput(message: MirrorMessage): TextPart[] {
  const marker: TextPart = { type: "text", text: replayMarker(message.replayId, message.by), mentions: [], visibility: "agent-only" };
  return message.text.trim() === "" ? [marker] : [{ type: "text", text: message.text, mentions: [] }, marker];
}

/** "Alice (Design)": a project per teammate, per team. */
export function memberProjectName(name: string, teamName: string | null): string {
  return `${name} (${teamName ?? "team"})`;
}

export function isNotFound(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 404;
}

export function createMirrorHost(bb: BbPluginApi, store: MirrorStore): MirrorHost {
  const { sdk } = bb;
  return {
    async projectFor(member) {
      const known = store.project(member.id);
      const name = memberProjectName(member.name, member.teamName);
      if (known !== null) {
        try {
          const project = await sdk.projects.get({ projectId: known.projectId });
          // Follow the member's name in the hub, not a name the user gave the project here.
          if (known.name !== name) {
            if (project.name === known.name) await sdk.projects.update({ projectId: known.projectId, name });
            store.setProject(member.id, known.projectId, name);
          }
          return known.projectId;
        } catch (error) {
          if (!isNotFound(error)) throw error; // the user deleted the project: make a new one
        }
      }
      const { primaryHostId: hostId } = await sdk.system.config();
      if (hostId === null) throw new Error("This bb has no machine to keep teammates' threads on");
      const path = join(bb.server.experimental_dataDir, "plugins", PLUGIN_ID, "mirrors", member.id.replace(/[^a-z0-9-]/gu, "-"));
      await sdk.files.mkdir({ hostId, path, recursive: true });
      const project = await sdk.projects.create({ name, source: { type: "local_path", hostId, path } });
      store.setProject(member.id, project.id, name);
      return project.id;
    },

    async spawn({ projectId, title, message, metadata }) {
      const thread = await sdk.threads.spawn({
        projectId,
        environment: { type: "project-default" },
        providerId: MIRROR_PROVIDER_ID,
        model: MIRROR_MODEL_ID,
        title,
        input: toInput(message),
        pluginMetadata: metadata,
      });
      return thread.id;
    },

    async send(threadId, message) {
      await sdk.threads.send({ threadId, mode: "queue-if-active", input: toInput(message) });
    },

    async rename(threadId, title) {
      await sdk.threads.update({ threadId, title });
    },

    async archive(threadId) {
      await sdk.threads.archive({ threadId });
    },

    async unarchive(threadId) {
      await sdk.threads.unarchive({ threadId });
    },

    async remove(threadId) {
      await sdk.threads.delete({ threadId, childThreadsConfirmed: true });
    },

    async state(threadId) {
      try {
        const thread = await sdk.threads.get({ threadId });
        if (thread.deletedAt !== null) return "missing";
        if (thread.archivedAt !== null) return "archived";
        return thread.status === "idle" || thread.status === "error" ? "idle" : "active";
      } catch (error) {
        if (isNotFound(error)) return "missing";
        throw error;
      }
    },
  };
}
