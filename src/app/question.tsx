// The form for a question of the user's agent (turns/questions.ts).

import { useState } from "react";
import type { PluginAppBuilder, PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { QUESTION_RENDERER, questionFormSchema, type Answers } from "../turns/questions.ts";

function Question({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const form = questionFormSchema.safeParse(interaction.payload);
  const [answers, setAnswers] = useState<Answers>({});
  const [busy, setBusy] = useState(false);
  if (!form.success) return null;
  const { questions, code } = form.data;

  const answerOf = (id: string) => answers[id] ?? { selected: [] };
  const isAnswered = (id: string): boolean => answerOf(id).selected.length > 0 || (answerOf(id).freeText ?? "").trim() !== "";
  const complete = questions.every((question) => question.required === false || isAnswered(question.id));
  const send = (value: Answers): void => {
    setBusy(true);
    submit(value).catch(() => setBusy(false));
  };
  const pick = (id: string, value: string, multiSelect: boolean): void => {
    const { selected } = answerOf(id);
    const next = !multiSelect ? [value] : selected.includes(value) ? selected.filter((entry) => entry !== value) : [...selected, value];
    const all = { ...answers, [id]: multiSelect ? { ...answerOf(id), selected: next } : { selected: next } };
    setAnswers(all);
    if (questions.length === 1 && !multiSelect) send(all); // one choice is the whole answer
  };
  const type = (id: string, freeText: string, multiSelect: boolean): void =>
    setAnswers({ ...answers, [id]: { selected: multiSelect ? answerOf(id).selected : [], freeText } });

  return (
    <form
      className="flex flex-col gap-4 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (complete && !busy) send(answers);
      }}
    >
      {questions.map((question, index) => (
        <fieldset key={question.id} disabled={busy} className="flex flex-col gap-2">
          <legend className="mb-2 text-sm font-medium">{question.prompt}</legend>
          {index === 0 && code !== null ? (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted px-3 py-2 font-mono text-xs">{code}</pre>
          ) : null}
          {(question.options ?? []).map((option) => {
            const selected = answerOf(question.id).selected.includes(option.value);
            return (
              <button
                key={option.value}
                type="button"
                role={question.multiSelect ? "checkbox" : "radio"}
                aria-checked={selected}
                onClick={() => pick(question.id, option.value, question.multiSelect)}
                className={cn("rounded-md border border-border px-3 py-2 text-left text-sm hover:bg-accent", selected && "border-foreground bg-accent")}
              >
                {option.label}
                {option.description === undefined ? null : <span className="block text-xs text-muted-foreground">{option.description}</span>}
              </button>
            );
          })}
          {question.allowFreeText ? (
            <Input
              value={answerOf(question.id).freeText ?? ""}
              onChange={(event) => type(question.id, event.target.value, question.multiSelect)}
              placeholder="Your own answer"
              aria-label="Your own answer"
            />
          ) : null}
        </fieldset>
      ))}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void cancel()}>
          Cancel
        </Button>
        <Button type="submit" disabled={!complete || busy}>
          Send
        </Button>
      </div>
    </form>
  );
}

export function registerQuestion(app: PluginAppBuilder): void {
  app.slots.pendingInteraction({ id: QUESTION_RENDERER, component: Question });
}
