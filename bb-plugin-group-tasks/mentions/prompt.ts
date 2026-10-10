import type { BbPluginApi } from "@get-bb/plugin-sdk";

import type { TasksStore } from "../db";
import { errorMessage } from "../shared/errors";
import { markdownToPromptText, type PromptText } from "../shared/mention-links";

/**
 * A prompt text with the task markdown's mention links as bb mentions. Plugin
 * mentions (other tasks, Linear issues, …) make bb attach their context.
 */
export function taskPromptText(
  bb: BbPluginApi,
  store: TasksStore,
  markdown: string,
  options: { taskKey: string; includePluginMentions: boolean },
): PromptText {
  return markdownToPromptText(markdown, {
    tasksPluginId: bb.pluginId,
    resolveTaskId: (key) => store.getTaskByKey(key)?.id ?? null,
    plainTaskKeys: [options.taskKey],
    includePluginMentions: options.includePluginMentions,
  });
}

/** bb rejects a prompt when a mentioned plugin item fails to resolve. */
export function isPluginMentionResolveError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "plugin_mention_resolve_failed"
  );
}

/**
 * Send with plugin mentions; if one of them cannot be resolved, send again
 * with those mentions as plain text rather than fail the whole request.
 */
export async function withPluginMentionFallback<T>(
  bb: BbPluginApi,
  send: (includePluginMentions: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await send(true);
  } catch (error) {
    if (!isPluginMentionResolveError(error)) throw error;
    bb.log.warn(`Sending without plugin mention context: ${errorMessage(error)}`);
    return send(false);
  }
}
