import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { experimental_useCodeTheme as useCodeTheme, experimental_useRpcQuery as useRpcQuery, ThreadChat, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { contract, type Card, type CardType } from "../contract";
import { Fence, useThreadActions } from "../vendor/genui/ui/Fence";
import { Fields } from "./add-card";
import { embedUrl, pageDocument, templateDocument } from "./frame";
import { Title } from "./prompts";

// Excalidraw handles keys and the clipboard on its container and on document.
// Keys stop at the card for React only, so bb's own shortcuts still work.
const stopKeys = (event: SyntheticEvent) => { event.isPropagationStopped = () => true; };
const stop = (event: SyntheticEvent) => event.stopPropagation();

type Props = { id: string; card: Card; onChange: (id: string, card: Card) => void };

export const CardView = memo(function CardView({ id, card, onChange }: Props) {
  switch (card.kind) {
    case "chat": return <Chat threadId={card.threadId} />;
    case "url": return <Shell title={new URL(card.url).hostname} action={<OpenLink url={card.url} />}><iframe title={card.url} src={embedUrl(card.url)} className="size-full border-0" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-presentation" allow="fullscreen; clipboard-write" /></Shell>;
    case "html": return <Page title={card.title ?? "HTML"} html={card.html} />;
    case "genui": return <GenUi id={id} card={card} />;
    case "custom": return <Custom id={id} card={card} onChange={onChange} />;
  }
}, (a, b) => a.id === b.id && a.onChange === b.onChange && JSON.stringify(a.card) === JSON.stringify(b.card));

/** The header drags the card (Excalidraw sees the pointer through it); the body is always live. */
function Shell({ title, action, children }: { title: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <div data-board-card="" className="flex size-full flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground shadow-sm">
      <div data-board-card-header="" className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-surface-recessed px-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="pointer-events-auto flex items-center">{action}</span>
      </div>
      <div className="pointer-events-auto relative min-h-0 flex-1 overflow-auto" onKeyDown={stopKeys} onCopy={stop} onCut={stop} onPaste={stop}>{children}</div>
    </div>
  );
}

const HeaderButton = ({ label, icon, onClick }: { label: string; icon: "ExternalLink" | "Settings"; onClick: () => void }) => (
  <Button variant="ghost" size="icon" className="size-6" aria-label={label} onClick={onClick}><Icon name={icon} className="size-3.5" /></Button>
);

function OpenLink({ url }: { url: string }) {
  const navigate = useBbNavigate();
  return <HeaderButton label="Открыть оригинал" icon="ExternalLink" onClick={() => void navigate.openUrl(url)} />;
}

function Page({ title, html }: { title: string; html: string }) {
  const { mode } = useCodeTheme();
  const page = useMemo(() => pageDocument(html), [html, mode]); // eslint-disable-line -- the colors follow the mode
  return <Shell title={title}><iframe title={title} srcDoc={page} className="size-full border-0 bg-white" sandbox="allow-scripts allow-forms allow-popups" /></Shell>;
}

function Chat({ threadId }: { threadId: string }) {
  const navigate = useBbNavigate();
  return (
    <Shell title={<Title id={threadId} />} action={<HeaderButton label="Открыть чат" icon="ExternalLink" onClick={() => navigate.toThread(threadId)} />}>
      <ThreadChat threadId={threadId} variant="compact" className="h-full" />
    </Shell>
  );
}

function GenUi({ id, card }: { id: string; card: Extract<Card, { kind: "genui" }> }) {
  const navigate = useBbNavigate();
  const actions = useThreadActions();
  return (
    <Shell title={card.title ?? "GenUI"} action={<HeaderButton label="Открыть исходный чат" icon="ExternalLink" onClick={() => navigate.toThread(card.threadId)} />}>
      {/* Not the reply's own message id: a copy on a board stays usable after the chat moves on. */}
      <div className="px-3"><Fence language={card.language} code={card.code} complete stateKey={`boards.genui:${id}`} threadId={card.threadId} messageId={`board-${id}`} fence={0} actions={actions} /></div>
    </Shell>
  );
}

function Custom({ id, card, onChange }: { id: string; card: Extract<Card, { kind: "custom" }>; onChange: Props["onChange"] }) {
  const { data } = useRpcQuery({ contract, method: "types_list", input: null });
  const type = data?.types.find((t) => t.name === card.type);
  const [editing, setEditing] = useState(false);
  if (type === undefined) return <Shell title={card.type}><Notice>{data === undefined ? "Загружаю…" : `Тип «${card.type}» удалён или ещё не создан.`}</Notice></Shell>;
  return (
    <Shell title={type.title} action={type.fields.length === 0 ? null : <HeaderButton label="Настройки карточки" icon="Settings" onClick={() => setEditing(!editing)} />}>
      {editing
        ? <div className="p-3"><Fields type={type} initial={card.props} submit="Сохранить" onSubmit={(props) => { onChange(id, { ...card, props }); setEditing(false); }} /></div>
        : <Template type={type} source={card.source ?? type.source} props={card.props} />}
    </Shell>
  );
}

function Template({ type, source, props }: { type: CardType; source: string | null; props: Record<string, string> }) {
  const { mode } = useCodeTheme();
  const rpc = useRpc<typeof contract>();
  const frame = useRef<HTMLIFrameElement>(null);
  const loaded = useRef(false);
  const { data: result, error } = useRpcQuery({ contract, method: "source_data", input: { source: source ?? "none", props }, enabled: source !== null });
  const page = useMemo(() => { loaded.current = false; return templateDocument(type.html, mode); }, [type.html, mode]);
  const post = useCallback(() => {
    if (!loaded.current || (source !== null && result?.status !== "ok")) return;
    frame.current?.contentWindow?.postMessage({ type: "board:data", data: result?.status === "ok" ? result.data : null, props }, "*");
  }, [result, props, source]);
  useEffect(post, [post]);

  if (result?.status === "approve")
    return (
      <div className="space-y-3 p-3 text-sm">
        <p>Источник «{source}» хочет выполнять на сервере bb команду:</p>
        <pre className="max-h-40 overflow-auto rounded-md bg-surface-recessed p-2 text-xs whitespace-pre-wrap">{result.command}</pre>
        <Button onClick={() => void rpc.call("source_approve", { source: source!, hash: result.hash })}>Разрешить</Button>
      </div>
    );
  const failure = error?.message ?? (result?.status === "error" ? result.error : null);
  return (
    <>
      <iframe ref={frame} title={type.title} srcDoc={page} sandbox="allow-scripts" className="size-full border-0" onLoad={() => { loaded.current = true; post(); }} />
      {failure === null ? null : <p role="alert" className="absolute inset-x-0 bottom-0 border-t border-border bg-background px-3 py-1.5 text-xs text-destructive">{failure}</p>}
    </>
  );
}

const Notice = ({ children }: { children: ReactNode }) => <p className="p-3 text-sm text-muted-foreground">{children}</p>;
