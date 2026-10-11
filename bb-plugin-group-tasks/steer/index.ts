import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { taskPromptText, withPluginMentionFallback } from "../mentions/prompt";
import { errorMessage } from "../shared/errors";
import { isSideChatShapedThread } from "../shared/side-chat";
import { taskWorkflowBrief } from "../delegate/workflows";

interface DeliverCommentInput {
  taskId: string;
  commentId: string;
  body: string;
  authorName: string;
}

function steerPrompt(
  taskKey: string,
  authorName: string,
  body: string,
  hasWorkflows: boolean,
): string {
  return (
    `New comment on task ${taskKey} from ${authorName}: ${body}\n\n` +
    "Treat this as updated context for your work on this task; " +
    `reply via bb tasks comment ${taskKey} when relevant.` +
    (hasWorkflows
      ? "\n\nThis task has a workflow. Compare this comment with the plan (bb workflow-graph show) and keep the plan in step: take, close, add, or change the steps your work covers."
      : "")
  );
}

export async function deliverCommentToLatestAgent(
  bb: BbPluginApi,
  store: TasksStore,
  input: DeliverCommentInput,
): Promise<number> {
  const task = store.getTask(input.taskId);
  if (!task) throw new Error(`Task not found: ${input.taskId}`);

  const latestReply = store.getLatestAgentComment(
    input.taskId,
    input.commentId,
  );
  if (!latestReply || latestReply.threadId === null) return 0;

  const threadId = latestReply.threadId;
  try {
    const thread = await bb.sdk.threads.get({ threadId });
    if (isSideChatShapedThread(thread)) return 0;
    const prompt = steerPrompt(
      task.key,
      input.authorName,
      input.body,
      (await taskWorkflowBrief(bb, task.id)) !== null,
    );
    await withPluginMentionFallback(bb, (includePluginMentions) =>
      bb.sdk.threads.send({
        threadId,
        input: [
          {
            type: "text",
            ...taskPromptText(bb, store, prompt, {
              taskKey: task.key,
              includePluginMentions,
            }),
          },
        ],
        mode: "steer-if-active",
      }),
    );
    return 1;
  } catch (error) {
    bb.log.warn(
      `failed to deliver comment ${input.commentId} to thread ${threadId}: ${errorMessage(error)}`,
    );
    return 0;
  }
}
