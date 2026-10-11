import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

// The task's workflows come from the optional workflow-graph plugin. It
// writes the section itself (current plans and how to keep them in step);
// without the plugin, or when it is slow, task threads simply get no section.
const WORKFLOW_PLUGIN_ID = "workflow-graph";
const BRIEF_TIMEOUT_MS = 2_000;
const briefOutput = z.object({ text: z.string().nullable() });

/** The Workflows section for a task thread's prompt; null without one. */
export async function taskWorkflowBrief(
  bb: BbPluginApi,
  taskId: string,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const output = await Promise.race([
      bb.sdk.plugins.callRpc({
        pluginId: WORKFLOW_PLUGIN_ID,
        method: "taskBrief",
        input: { taskId },
        outputSchema: briefOutput,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), BRIEF_TIMEOUT_MS);
      }),
    ]);
    return output.text?.trim() || null;
  } catch (error) {
    bb.log.debug(`no workflow brief for ${taskId}: ${String(error)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
