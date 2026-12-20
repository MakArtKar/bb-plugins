// "Промпты" in bb's right panel: the threads started from this board, live and archived.
import { useEffect, useState } from "react";
import {
  experimental_showErrorToast as showErrorToast, experimental_ThreadStatusGlyph as ThreadStatusGlyph, experimental_useFixedTabTarget as useFixedTabTarget,
  experimental_useRpcQuery as useRpcQuery, experimental_useThread as useThread, experimental_useThreadRequests as useThreadRequests, experimental_threadDisplayTitle as threadDisplayTitle, ThreadChat, useBbNavigate, useSdk,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { contract } from "../contract";

export const PROMPTS_TAB = {
  id: "prompts",
  context: { kind: "nav-panel", panelId: "boards" },
  availability: "fixed",
  experimental_target: { validate: (value: unknown): value is { thread: string } => typeof (value as { thread?: unknown } | null)?.thread === "string" },
} as const;

const GLYPH = { idle: "none", working: "runtime", waiting: "waiting-for-input", failed: "unread-error" } as const;

export const PromptsTab = ({ subPath }: { subPath: string }) => <Prompts key={subPath} board={subPath} />;

function Prompts({ board }: { board: string }) {
  const { data, error } = useRpcQuery({ contract, method: "prompts_list", input: { board } });
  const target = useFixedTabTarget(PROMPTS_TAB);
  const [open, setOpen] = useState<string | null>(null);
  const [showArchive, setShowArchive] = useState(false);
  const navigate = useBbNavigate();
  useEffect(() => {
    if (target === null) return;
    setOpen(target.target.thread);
    target.clear();
  }, [target]);

  const row = ({ id, archived, state }: { id: string; archived: boolean; state: keyof typeof GLYPH }) => (
    <li key={id} className="flex items-center gap-1 rounded-md px-1 hover:bg-state-hover">
      <button type="button" onClick={() => setOpen(id)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-1 py-2 text-left text-sm">
        <span className="min-w-0 flex-1 truncate"><Title id={id} /></span>
        {archived ? null : <ThreadStatusGlyph indicator={GLYPH[state]} size="compact" />}
      </button>
      <ArchiveButton id={id} archived={archived} />
    </li>
  );

  if (open !== null) {
    const archived = data?.threads.find((t) => t.id === open)?.archived ?? false;
    return (
      <div className="flex h-full flex-col">
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-1 text-sm">
          <IconButton label="Все промпты" icon="ArrowLeft" onClick={() => setOpen(null)} />
          <span className="min-w-0 flex-1 truncate"><Title id={open} /></span>
          <IconButton label="Открыть тред отдельно" icon="ExternalLink" onClick={() => navigate.toThread(open)} />
          <ArchiveButton id={open} archived={archived} onDone={() => setOpen(null)} />
        </div>
        <div className="min-h-0 flex-1"><ThreadChat threadId={open} variant="compact" permissionPolicy="editable" className="h-full" /></div>
      </div>
    );
  }
  const live = data?.threads.filter((t) => !t.archived) ?? [];
  const archive = data?.threads.filter((t) => t.archived) ?? [];
  return (
    <div className="h-full space-y-2 overflow-auto p-2">
      {error === null || error === undefined ? null : <p role="alert" className="p-2 text-sm text-destructive">{error.message}</p>}
      {data !== undefined && live.length === 0 ? <p className="p-2 text-sm text-muted-foreground">Здесь будут треды этой доски. Чтобы начать, нажмите «+ Карточка» и опишите, что добавить.</p> : null}
      <ul>{live.map(row)}</ul>
      {archive.length === 0 ? null : (
        <>
          <Button variant="ghost" size="sm" aria-expanded={showArchive} onClick={() => setShowArchive(!showArchive)}>Архив ({archive.length})</Button>
          {showArchive ? <ul className="text-muted-foreground">{archive.map(row)}</ul> : null}
        </>
      )}
    </div>
  );
}

/** bb's own ThreadTitle stays empty for threads outside the sidebar: hidden or archived. */
export function Title({ id }: { id: string }) {
  const { thread } = useThread(id);
  return thread === null ? "…" : threadDisplayTitle(thread);
}

function ArchiveButton({ id, archived, onDone }: { id: string; archived: boolean; onDone?: () => void }) {
  const sdk = useSdk();
  const { requestArchive } = useThreadRequests();
  const [busy, setBusy] = useState(false);
  const run = () => {
    setBusy(true);
    (archived ? sdk.threads.unarchive({ threadId: id }) : requestArchive([id]))
      .then(onDone, (error: unknown) => showErrorToast({ error, fallbackMessage: "Не получилось" }))
      .finally(() => setBusy(false));
  };
  return <IconButton label={archived ? "Вернуть из архива" : "В архив"} icon={archived ? "ArchiveRestore" : "Archive"} disabled={busy} onClick={run} />;
}

const IconButton = ({ label, icon, ...rest }: { label: string; icon: string; disabled?: boolean; onClick: () => void }) => (
  <Button variant="ghost" size="icon" className="size-7" aria-label={label} {...rest}><Icon name={icon} className="size-4" /></Button>
);
