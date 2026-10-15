// bb-plugin-file-tree — backend entry.
//
// Files panel: directory listings of the workspace, dotfiles included (the
// SDK's host listing hides them), read on the workspace's host.
//
// Review panel: git diffs of the workspace and its submodules, computed on
// the workspace's host. Its "Last step" mode needs snapshots: before a thread
// starts a turn, the message.dispatch hook snapshots the workspace on its
// host; when the thread goes idle or the turn fails, a second snapshot closes
// the step. The panel diffs the two (or the "before" snapshot against live
// files while the step is still running).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract, rpcContract, type Changes } from "./contract";

const BEFORE_SNAPSHOT_TIMEOUT_MS = 20_000;

export { rpcContract };

interface Workspace {
  environmentId: string;
  hostId: string;
  path: string;
  mergeBaseBranch: string | null;
}

export default async function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function workspaceOf(threadId: string): Promise<Workspace | null> {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread.environmentId) return null;
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    if (!environment.hostId || !environment.path) return null;
    return {
      environmentId: environment.id,
      hostId: environment.hostId,
      path: environment.path,
      // Same order as BB's own Diff tab.
      mergeBaseBranch: environment.mergeBaseBranch ?? environment.baseBranch ?? environment.defaultBranch ?? null,
    };
  }

  async function snapshot(threadId: string, workspace: Omit<Workspace, "mergeBaseBranch">, kind: "before" | "after", signal?: AbortSignal) {
    const result = await host.call(
      "snapshot",
      { threadId, environmentId: workspace.environmentId, path: workspace.path, kind },
      { hostId: workspace.hostId, signal },
    );
    if (result.taken) bb.realtime.publish("last-step-changed", { threadId });
  }

  async function snapshotAfter(threadId: string) {
    try {
      const workspace = await workspaceOf(threadId);
      if (workspace) await snapshot(threadId, workspace, "after");
    } catch (error) {
      bb.log.warn(`after-step snapshot failed for ${threadId}: ${String(error)}`);
    }
  }

  // Never blocks a message: on error or timeout the turn proceeds without a
  // fresh "before" snapshot.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const environment = ctx.environment;
    if (ctx.attempt !== "start-turn" || !environment?.hostId || !environment.path) {
      return { action: "proceed" };
    }
    const workspace = { environmentId: environment.id, hostId: environment.hostId, path: environment.path };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BEFORE_SNAPSHOT_TIMEOUT_MS);
    try {
      await snapshot(ctx.thread.id, workspace, "before", controller.signal);
    } catch (error) {
      bb.log.warn(`before-step snapshot failed for ${ctx.thread.id}: ${String(error)}`);
    } finally {
      clearTimeout(timer);
    }
    return { action: "proceed" };
  });

  bb.events.on("thread.idle", ({ thread }) => snapshotAfter(thread.id));
  bb.events.on("turn.failed", (event) => snapshotAfter(event.threadId));
  bb.events.on("thread.deleted", async ({ thread }) => {
    const environmentId = thread.environmentId;
    if (!environmentId) return;
    const environment = await bb.sdk.environments.get({ environmentId }).catch(() => null);
    if (!environment?.hostId) return;
    await host.call("forget", { environmentId, threadId: thread.id }, { hostId: environment.hostId });
  });

  bb.rpc.register(rpcContract, {
    directory: async ({ threadId, path }) => {
      const workspace = await workspaceOf(threadId);
      if (!workspace) throw new Error("This thread has no workspace.");
      return host.call("directory", { root: workspace.path, path }, { hostId: workspace.hostId });
    },
    changes: async ({ threadId, repo, target }): Promise<Changes | null> => {
      const workspace = await workspaceOf(threadId);
      if (!workspace) return null;
      return host.call(
        "changes",
        {
          threadId,
          environmentId: workspace.environmentId,
          path: workspace.path,
          repo,
          target,
          mergeBaseBranch: workspace.mergeBaseBranch,
        },
        { hostId: workspace.hostId },
      ) as Promise<Changes>;
    },
  });
}
