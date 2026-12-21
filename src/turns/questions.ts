// Questions of the user's agent while it answers in a teammate's thread.
//
// The agent works in a hidden thread, so its question would wait there unseen.
// It is asked in the copy of the teammate's thread instead, where the user
// wrote the message. Only they can answer; teammates see the question in the
// turn like any other step of the agent.

import { z } from "zod";

const optionSchema = z.object({ value: z.string(), label: z.string(), description: z.string().optional() });
const questionSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  multiSelect: z.boolean(),
  allowFreeText: z.boolean(),
  required: z.boolean().optional(),
  options: z.array(optionSchema).optional(),
});

/** What the form gets. */
export const questionFormSchema = z.object({
  /** Text under the first question that is shown as code: a command to allow, a plan. */
  code: z.string().nullable(),
  questions: z.array(questionSchema).min(1),
});
export type QuestionForm = z.infer<typeof questionFormSchema>;

export const answersSchema = z.record(z.string(), z.object({ selected: z.array(z.string()), freeText: z.string().optional() }));
export type Answers = z.infer<typeof answersSchema>;

export const QUESTION_RENDERER = "question";

const NO_ANSWER = "(The user closed the question without an answer.)";

const grantSchema = z.record(z.string(), z.unknown()).nullable();
const decisionSchema = z.enum(["allow_once", "allow_for_session", "deny"]);
const DECISION_LABELS: Record<z.infer<typeof decisionSchema>, string> = {
  allow_once: "Allow once",
  allow_for_session: "Allow for this thread",
  deny: "Deny",
};

const askedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user_question"), questions: z.array(questionSchema).min(1) }),
  z.object({
    kind: z.literal("approval"),
    reason: z.string().nullable(),
    availableDecisions: z.array(decisionSchema).min(1),
    subject: z.object({
      kind: z.string(),
      command: z.string().optional(),
      plan: z.string().optional(),
      tool: z.string().optional(),
      toolName: z.string().nullable().optional(),
      writeScope: z.string().nullable().optional(),
      permissions: grantSchema.optional(),
      sessionGrant: grantSchema.optional(),
    }),
  }),
]);
type Asked = z.infer<typeof askedSchema>;

export interface QuestionsDeps {
  /** Show the form in the copy; the user's answers, or null when they closed it. */
  ask(mirrorId: string, title: string, form: QuestionForm, signal: AbortSignal): Promise<unknown>;
  resolve(threadId: string, interactionId: string, resolution: Record<string, unknown>): Promise<void>;
  /** The agent asks something that cannot be passed on: end its answer. */
  giveUp(threadId: string): void;
  /** Whether the agent still waits. */
  isPending(threadId: string, interactionId: string): Promise<boolean>;
  log(level: "info" | "warn", message: string, data?: Record<string, unknown>): void;
}

function toForm(asked: Asked): { title: string; form: QuestionForm } {
  if (asked.kind === "user_question") return { title: "A question from your agent", form: { code: null, questions: asked.questions } };
  const { subject } = asked;
  const what =
    subject.kind === "plan"
      ? "Your agent asks to start with this plan"
      : subject.kind === "file_change"
        ? `Your agent asks to change files${subject.writeScope == null ? "" : ` in ${subject.writeScope}`}`
        : subject.command === undefined
          ? `Your agent asks to use ${subject.tool ?? subject.toolName ?? "more permissions"}`
          : "Your agent asks to run a command";
  return {
    title: "Your agent asks for permission",
    form: {
      code: subject.command ?? subject.plan ?? null,
      questions: [
        {
          id: "decision",
          prompt: asked.reason === null ? what : `${what}: ${asked.reason}`,
          multiSelect: false,
          allowFreeText: false,
          options: asked.availableDecisions.map((value) => ({ value, label: DECISION_LABELS[value] })),
        },
      ],
    },
  };
}

/** `answers` is null when the user closed the form. bb has no "no answer", so the agent is told in words. */
function toResolution(asked: Asked, answers: Answers | null): Record<string, unknown> {
  if (asked.kind === "user_question") {
    return { kind: "user_answer", answers: answers ?? Object.fromEntries(asked.questions.map((question) => [question.id, { selected: [], freeText: NO_ANSWER }])) };
  }
  const decision = decisionSchema.catch("deny").parse(answers?.decision?.selected[0]);
  if (decision === "deny") return { decision };
  const { permissions = null, sessionGrant = null } = asked.subject;
  return { decision, grantedPermissions: permissions ?? (decision === "allow_for_session" ? sessionGrant : null) };
}

export class Questions {
  private readonly open = new Map<string, { threadId: string; abort: AbortController }>();
  private readonly deps: QuestionsDeps;

  constructor(deps: QuestionsDeps) {
    this.deps = deps;
  }

  async asked(threadId: string, mirrorId: string, interaction: { id: string; payload: unknown }): Promise<void> {
    const { id } = interaction;
    if (this.open.has(id)) return;
    const parsed = askedSchema.safeParse(interaction.payload);
    if (!parsed.success) {
      // A form of another plugin or of the provider: it cannot be shown elsewhere.
      this.deps.log("info", "the agent asked something that can only be shown in its own thread", { thread: threadId });
      this.deps.giveUp(threadId);
      return;
    }
    const abort = new AbortController();
    this.open.set(id, { threadId, abort });
    try {
      const { title, form } = toForm(parsed.data);
      const answers = answersSchema.nullable().parse(await this.deps.ask(mirrorId, title, form, abort.signal));
      if (abort.signal.aborted) return;
      await this.deps.resolve(threadId, id, toResolution(parsed.data, answers));
    } finally {
      this.open.delete(id);
    }
  }

  /** The hidden thread's questions changed: close the forms nobody waits for. */
  async changed(threadId: string): Promise<void> {
    for (const [id, entry] of this.open) {
      if (entry.threadId === threadId && !(await this.deps.isPending(threadId, id))) entry.abort.abort();
    }
  }
}
