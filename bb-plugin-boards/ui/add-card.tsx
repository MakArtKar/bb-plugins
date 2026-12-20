import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { experimental_NewThreadComposer as NewThreadComposer, experimental_useRpcQuery as useRpcQuery, useSdk, type NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cardSchema, contract, type Card, type CardType } from "../contract";

type Size = { width: number; height: number };
/** bb's "Don't work in a project": boards belong to no project. */
const NO_PROJECT = "proj_personal";
const TEXTAREA = "min-h-40 w-full rounded-md border border-border bg-background p-2 font-mono text-xs";

export function AddCard({ open, onClose, onAdd, onPrompt }: { open: boolean; onClose: () => void; onAdd: (card: Card, size: Size) => Promise<void>; onPrompt: (request: NewThreadRequest) => Promise<void> }) {
  const [kind, setKind] = useState("prompt");
  const [problem, setProblem] = useState<string | null>(null);
  const { data } = useRpcQuery({ contract, method: "types_list", input: null });
  useEffect(() => { if (open) setProblem(null); }, [open, kind]);
  const type = data?.types.find((t) => `type:${t.name}` === kind);
  const add = (value: unknown, size: Size) => {
    const card = cardSchema.safeParse(value);
    if (!card.success) return setProblem(card.error.issues[0]?.message ?? "Не получилось");
    onAdd(card.data, size).catch((cause: Error) => setProblem(cause.message));
  };
  const tab = (id: string, label: string) => <Button key={id} size="sm" variant={kind === id ? "default" : "outline"} aria-pressed={kind === id} onClick={() => setKind(id)}>{label}</Button>;
  return (
    <Dialog open={open} onOpenChange={(next: boolean) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader><DialogTitle>Добавить карточку</DialogTitle></DialogHeader>
        <div className="flex flex-wrap gap-2">
          {tab("prompt", "По промпту")}{tab("chat", "Чат")}{tab("url", "Ссылка")}{tab("html", "HTML")}
          {data?.types.map((t) => tab(`type:${t.name}`, t.title))}
        </div>
        {kind === "prompt" ? <NewThreadComposer layout="document" defaultProjectId={NO_PROJECT} placeholder="Что добавить на доску? Например: погода в Москве на неделю" onSubmit={onPrompt} /> : null}
        {kind === "chat" ? <ThreadPicker onPick={(threadId) => add({ kind: "chat", threadId }, { width: 460, height: 620 })} /> : null}
        {kind === "url" ? <TextForm label="Адрес страницы" onSubmit={(url) => add({ kind: "url", url }, { width: 720, height: 480 })} /> : null}
        {kind === "html" ? <TextForm label="HTML страницы" multiline onSubmit={(html) => add({ kind: "html", html }, { width: 480, height: 360 })} /> : null}
        {type === undefined ? null : <Fields key={type.name} type={type} initial={{}} submit="Добавить" onSubmit={(props) => add({ kind: "custom", type: type.name, props }, type)} />}
        {problem === null ? null : <p role="alert" className="text-sm text-destructive">{problem}</p>}
      </DialogContent>
    </Dialog>
  );
}

function TextForm({ label, multiline, onSubmit }: { label: string; multiline?: boolean; onSubmit: (text: string) => void }) {
  const [text, setText] = useState("");
  const submit = (event: FormEvent) => { event.preventDefault(); onSubmit(text.trim()); };
  return (
    <form onSubmit={submit} className="space-y-3">
      {multiline ? <textarea aria-label={label} placeholder={label} className={TEXTAREA} value={text} onChange={(e) => setText(e.target.value)} />
        : <Input aria-label={label} placeholder="https://…" value={text} onChange={(e) => setText(e.target.value)} />}
      <Button type="submit" disabled={text.trim() === ""}>Добавить</Button>
    </form>
  );
}

export function Fields({ type, initial, submit, onSubmit }: { type: CardType; initial: Record<string, string>; submit: string; onSubmit: (props: Record<string, string>) => void }) {
  const [values, setValues] = useState(() => Object.fromEntries(type.fields.map((f) => [f.name, initial[f.name] ?? f.default])));
  return (
    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); onSubmit(values); }}>
      {type.fields.map((field): ReactNode => (
        <label key={field.name} className="block space-y-1 text-sm">
          <span>{field.label}</span>
          <Input value={values[field.name]} onChange={(e) => setValues({ ...values, [field.name]: e.target.value })} />
        </label>
      ))}
      <Button type="submit">{submit}</Button>
    </form>
  );
}

function ThreadPicker({ onPick }: { onPick: (threadId: string) => void }) {
  const sdk = useSdk();
  const [threads, setThreads] = useState<{ id: string; label: string }[] | null>(null);
  const [query, setQuery] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    sdk.threads.list({ limit: 200, archived: false, signal: abort.signal }).then(
      (list: any) => setThreads((Array.isArray(list) ? list : list.threads).map((t: any) => ({ id: t.id, label: t.title ?? t.titleFallback ?? t.id }))),
      (cause: Error) => { if (!abort.signal.aborted) setProblem(cause.message); },
    );
    return () => abort.abort();
  }, [sdk]);
  const found = threads?.filter((t) => `${t.label} ${t.id}`.toLowerCase().includes(query.toLowerCase())).slice(0, 50);
  return (
    <div className="space-y-2">
      <Input aria-label="Найти чат" placeholder="Найти чат" value={query} onChange={(e) => setQuery(e.target.value)} />
      <ul className="max-h-64 overflow-auto rounded-md border border-border">
        {found?.map((t) => <li key={t.id}><button type="button" onClick={() => onPick(t.id)} className="w-full cursor-pointer truncate px-3 py-1.5 text-left text-sm hover:bg-state-hover">{t.label}</button></li>)}
        {found?.length === 0 ? <li className="px-3 py-2 text-sm text-muted-foreground">Ничего не нашлось</li> : null}
        {threads === null ? <li className="px-3 py-2 text-sm text-muted-foreground">{problem ?? "Загружаю…"}</li> : null}
      </ul>
    </div>
  );
}
