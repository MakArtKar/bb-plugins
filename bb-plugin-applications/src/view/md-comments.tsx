// A Markdown viewer that takes comments on selected text: select a passage,
// click "Комментарий", write the remark, and send all pending remarks to the
// thread as one message. The message follows the PDF viewer's format
// ("PDF comment on `<file>` …"), so agents read both the same way:
//
//   Markdown comment on `applications/…/cover-letter.md`:
//   > the quoted passage
//   the remark
//
// Pending comments survive a reload (localStorage) and are highlighted with
// the CSS Custom Highlight API where the browser has it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Markdown, useBbContext, useSdk, type PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";
import { formatComments, type Pending } from "../comments";
import { errorText, textareaClass } from "./common";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";


function encodePath(path: string): string {
  return path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
}

/** BB API URL of the file's bytes (as bb-plugin-ipynb reads them). */
export function fileUrl(path: string, source: PluginFileOpenerProps["source"]): string | null {
  const encoded = encodePath(path);
  switch (source.kind) {
    case "workspace": {
      if (source.environmentId !== null) return `/api/v1/environments/${encodeURIComponent(source.environmentId)}/files/${encoded}`;
      if (source.projectId === null) return null;
      const project = `/api/v1/projects/${encodeURIComponent(source.projectId)}`;
      return source.experimental_hostId ? `${project}/hosts/${encodeURIComponent(source.experimental_hostId)}/files/${encoded}` : `${project}/files/${encoded}`;
    }
    case "host":
      return source.threadId === null ? null : `/api/v1/threads/${encodeURIComponent(source.threadId)}/host-files/${encoded}`;
    case "thread-storage":
      return source.threadId === null ? null : `/api/v1/threads/${encodeURIComponent(source.threadId)}/thread-storage/files/${encoded}`;
  }
}


function useFileText(url: string | null) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    if (!url) {
      setError("Файл нельзя прочитать из этого места.");
      return;
    }
    fetch(url, { credentials: "same-origin", cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const next = await response.text();
        setText((current) => (current === next ? current : next));
        setError(null);
      })
      .catch((cause) => setError(errorText(cause)));
  }, [url]);
  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);
  return { text, error, reload: load };
}

function usePending(key: string): [Pending[], (next: Pending[]) => void] {
  const [pending, setPending] = useState<Pending[]>(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(key) ?? "[]") as Pending[];
      return Array.isArray(stored) ? stored : [];
    } catch {
      return [];
    }
  });
  const update = useCallback(
    (next: Pending[]) => {
      setPending(next);
      try {
        if (next.length) window.localStorage.setItem(key, JSON.stringify(next));
        else window.localStorage.removeItem(key);
      } catch {
        // private mode
      }
    },
    [key],
  );
  return [pending, update];
}

/** Ranges of the container's text that equal `quote` (first match). */
function rangeOf(container: HTMLElement, quote: string): Range | null {
  const target = quote.replace(/\s+/g, " ").trim();
  if (!target) return null;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let all = "";
  const starts: number[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
    starts.push(all.length);
    all += (node as Text).data;
  }
  // Compare with whitespace folded: map folded positions back to raw ones.
  let folded = "";
  const map: number[] = [];
  for (let i = 0; i < all.length; i++) {
    const ch = all[i]!;
    if (/\s/.test(ch)) {
      if (folded.endsWith(" ") || folded === "") continue;
      folded += " ";
    } else folded += ch;
    map.push(i);
  }
  const at = folded.indexOf(target);
  if (at < 0) return null;
  const from = map[at]!;
  const to = map[at + target.length - 1]! + 1;
  const locate = (offset: number) => {
    let index = starts.length - 1;
    while (index > 0 && starts[index]! > offset) index--;
    return { node: nodes[index]!, offset: Math.min(offset - starts[index]!, nodes[index]!.data.length) };
  };
  const start = locate(from);
  const end = locate(to);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

type HighlightRegistry = { set(name: string, highlight: unknown): void; delete(name: string): void };
type HighlightConstructor = new (...ranges: Range[]) => unknown;

export function MarkdownComments({ path, source, Original }: PluginFileOpenerProps) {
  const context = useBbContext();
  const sdk = useSdk();
  const threadId = source.threadId ?? context.threadId ?? null;
  const url = useMemo(() => fileUrl(path, source), [path, source]);
  const { text, error } = useFileText(url);
  const [raw, setRaw] = useState(false);
  const [pending, setPending] = usePending(`bb-applications:md:${source.environmentId ?? source.projectId ?? ""}:${path}`);
  const [selection, setSelection] = useState<{ quote: string; top: number; left: number } | null>(null);
  const [draft, setDraft] = useState<{ quote: string; body: string } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const file = source.kind === "thread-storage" ? `${path} (thread storage)` : path;

  // Where the selection ends, for the floating button.
  const readSelection = useCallback(() => {
    const selected = window.getSelection();
    const container = body.current;
    const box = scroller.current;
    if (!selected || selected.isCollapsed || !container || !box || selected.rangeCount === 0) {
      setSelection(null);
      return;
    }
    const range = selected.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      setSelection(null);
      return;
    }
    const quote = selected.toString().trim();
    if (!quote) {
      setSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const outer = box.getBoundingClientRect();
    setSelection({ quote, top: rect.bottom - outer.top + box.scrollTop + 6, left: Math.max(8, Math.min(rect.left - outer.left, outer.width - 160)) });
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      clearTimeout(timer);
      timer = setTimeout(readSelection, 250);
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [readSelection]);

  // Highlight the passages that have pending comments.
  useEffect(() => {
    const registry = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
    const Highlight = (globalThis as unknown as { Highlight?: HighlightConstructor }).Highlight;
    const container = body.current;
    if (!registry || !Highlight || !container) return;
    const ranges = pending.map((comment) => rangeOf(container, comment.quote)).filter((range): range is Range => range !== null);
    registry.set("ap-md-comments", new Highlight(...ranges));
    return () => registry.delete("ap-md-comments");
  }, [pending, text, raw]);

  const add = () => {
    if (!draft || !draft.body.trim()) return;
    setPending([...pending, { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, quote: draft.quote, body: draft.body.trim() }]);
    setDraft(null);
    setNotice(null);
  };

  const send = async () => {
    if (!threadId) {
      setNotice("Откройте файл из треда: здесь не к кому отправить.");
      return;
    }
    setSending(true);
    try {
      const result = (await sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text: formatComments(file, pending), mentions: [] }] } as Parameters<typeof sdk.threads.send>[0])) as { delivery?: string };
      const count = pending.length;
      setPending([]);
      setListOpen(false);
      setNotice(`${count} ${count === 1 ? "комментарий отправлен" : "комментариев отправлено"}${result.delivery === "queued" ? " (в очереди: агент сейчас занят)" : ""}.`);
    } catch (cause) {
      setNotice(`Не отправлено: ${errorText(cause)}`);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <style>{`::highlight(ap-md-comments){background-color:color-mix(in srgb,#eda100 35%,transparent)}`}</style>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={path}>
          {path.split("/").pop()}
        </span>
        {pending.length ? (
          <Button size="sm" variant="ghost" onClick={() => setListOpen((value) => !value)}>
            {pending.length} {pending.length === 1 ? "комментарий" : pending.length < 5 ? "комментария" : "комментариев"}
          </Button>
        ) : null}
        <Button size="sm" disabled={!pending.length || sending} onClick={() => void send()}>
          <Icon name="MessageSquare" className="size-4" />
          Отправить в тред
        </Button>
        <Button size="sm" variant="ghost" aria-pressed={raw} onClick={() => setRaw((value) => !value)}>
          {raw ? "Комментарии" : "Исходник"}
        </Button>
      </div>
      {notice ? <p className="shrink-0 px-3 py-1 text-xs text-muted-foreground">{notice}</p> : null}
      {listOpen && pending.length ? (
        <ul className="max-h-48 shrink-0 space-y-1 overflow-y-auto border-b border-border px-3 py-2">
          {pending.map((comment, index) => (
            <li key={comment.id} className="flex items-start gap-2 text-xs">
              <span className="shrink-0 tabular-nums text-muted-foreground">{index + 1}.</span>
              <span className="min-w-0 flex-1">
                <span className="text-muted-foreground">«{comment.quote.slice(0, 60)}{comment.quote.length > 60 ? "…" : ""}»</span> — {comment.body}
              </span>
              <button type="button" aria-label="Удалить комментарий" className="shrink-0 text-muted-foreground hover:text-foreground" onClick={() => setPending(pending.filter((item) => item.id !== comment.id))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {raw ? (
        <div className="min-h-0 flex-1">
          <Original />
        </div>
      ) : (
        <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {error && text === null ? <p className="text-sm text-destructive">{error}</p> : null}
          {text === null ? (
            error ? null : <p className="text-sm text-muted-foreground">Загрузка…</p>
          ) : (
            <div ref={body} className="select-text">
              <Markdown content={text.replace(/^---\n[\s\S]*?\n---\n/, "")} />
            </div>
          )}
          {selection && !draft ? (
            <button
              type="button"
              className="absolute z-10 inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs shadow-md hover:bg-state-hover"
              style={{ top: selection.top, left: selection.left }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setDraft({ quote: selection.quote, body: "" });
                setSelection(null);
              }}
            >
              <Icon name="MessageSquare" className="size-3.5" />
              Комментарий
            </button>
          ) : null}
        </div>
      )}
      {draft ? (
        <div className="shrink-0 border-t border-border px-3 py-2">
          <blockquote className="mb-1.5 max-h-20 overflow-y-auto border-l-2 border-border pl-2 text-xs text-muted-foreground">{draft.quote}</blockquote>
          <textarea
            className={cn(textareaClass, "min-h-16")}
            autoFocus
            placeholder="Комментарий или вопрос"
            value={draft.body}
            onChange={(event) => setDraft({ ...draft, body: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) add();
              if (event.key === "Escape") setDraft(null);
            }}
          />
          <div className="mt-1.5 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
              Отмена
            </Button>
            <Button size="sm" disabled={!draft.body.trim()} onClick={add}>
              Добавить
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
