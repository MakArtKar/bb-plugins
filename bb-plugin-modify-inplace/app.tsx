// bb-plugin-modify-inplace — "Modify inplace" in the text-selection menu of
// agent replies (and in each reply's action bar).
//
// It opens a small chat window next to the selection; several can be open
// at once. The first message starts a hidden fork of the thread (server.ts);
// the window then shows that fork's chat, which can move to the thread's
// right panel and is archived only by its Archive button. Each edit the agent applies replaces the reply on screen: the
// edits layer below renders the edited Markdown in place of the original,
// with Show original, Undo and Revert under it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { toast } from "sonner";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_usePluginId,
  Markdown,
  ThreadChat,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type PluginComposerApi,
  type PluginMessageActionContext,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { interceptCopy } from "@/lib/copy";
import { MessageBinder, observeMessages, rowKeyOf, WINDOW_ATTR, type BoundMessage } from "@/lib/dom";
import { assistantRowKey } from "@/lib/edits";
import { ThreadFileOpener, useMessageLinks } from "@/lib/message-links";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { MENTION_PROVIDER, parseUpdate, UPDATES_CHANNEL, type EditedMessage } from "@/lib/shared";
import {
  closeEditor,
  editsNow,
  mergeEdits,
  openEditor,
  raiseEditor,
  useEditWindows,
  useEdits,
  type Anchor,
  type EditRequest,
  type PanelParams,
} from "@/lib/store";
import "./app.css";

const WINDOW_WIDTH = 440;
const WINDOW_HEIGHT = 540;
/** About the height of the window before the chat starts: quote, field, buttons. */
const COMPOSE_HEIGHT = 300;
const MARGIN = 8;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function PencilIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M3 5h11M3 10h7M3 15h4M3 20h4" />
      <path d="M17.6 9.4a1.9 1.9 0 0 1 2.7 2.7L13.5 19l-3.5.9.9-3.5z" />
    </svg>
  );
}

function CloseIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className={className} aria-hidden>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

// ---------------------------------------------------------------- the action

/** The selection's place on screen, captured before the menu clears it. */
function selectionAnchor(): Anchor | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return { left: rect.left, top: rect.top, bottom: rect.bottom };
}

/** The bottom of the message's row: the action bar the user clicked. */
function rowAnchor(rowId: string): Anchor | null {
  for (const row of document.querySelectorAll("[data-timeline-row-id]")) {
    if (row.closest(`[${WINDOW_ATTR}]`) || rowKeyOf(row)?.rowId !== rowId) continue;
    const rect = row.getBoundingClientRect();
    return { left: rect.left, top: rect.bottom - 1, bottom: rect.bottom };
  }
  return null;
}

/** The clean-answers rewrite the selection was made in, as shown, or null. */
function selectionRewrite(): string | null {
  const node = window.getSelection()?.anchorNode ?? null;
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  const container = element?.closest<HTMLElement>("[data-bb-clean-answers]");
  const text = container?.innerText.trim() ?? "";
  return text ? text.slice(0, 40_000) : null;
}

function runAction(context: PluginMessageActionContext) {
  if (context.message.role !== "assistant") {
    toast.info("Modify inplace changes agent replies only.");
    return;
  }
  const rowId = assistantRowKey(context.message.id)?.rowId ?? context.message.id;
  const selected = context.selectedText?.trim() ?? "";
  const edited = editsNow().get(rowId)?.text ?? null;
  openEditor({
    threadId: context.threadId,
    rowId,
    sourceSeqEnd: Number.isInteger(context.message.sourceSeqEnd) ? context.message.sourceSeqEnd : null,
    selectedText: selected || edited || context.message.text,
    rewriteText: selected ? selectionRewrite() : null,
    wholeMessage: selected.length === 0,
    anchor: selected ? selectionAnchor() : rowAnchor(rowId),
    composer: context.composer ?? null,
    openPanel: (options) => context.openPanel(options),
  });
}

// --------------------------------------------------------- the edits layer

function EditedReply({
  item,
  cleaned,
  showingOriginal,
  onToggleOriginal,
  onUndo,
  onRevert,
}: {
  item: EditedMessage;
  /** clean-answers shows its rewrite of the edited text in place of both texts. */
  cleaned: boolean;
  showingOriginal: boolean;
  onToggleOriginal: () => void;
  onUndo: () => void;
  onRevert: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const links = useMessageLinks(item.threadId);
  const link = "cursor-pointer underline decoration-dotted underline-offset-2 hover:text-foreground";
  return (
    <div>
      {showingOriginal || cleaned ? null : (
        <div onClickCapture={links.onClickCapture}>
          <Markdown content={item.text ?? ""} experimental_document={links.document} />
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        <PencilIcon className="size-3.5" />
        <span title={item.summary ?? undefined}>
          {cleaned ? "Edited in place; the clean answer above retells the edited reply" : showingOriginal ? "Original reply" : "Edited in place"}
          {item.versions > 1 ? ` · ${item.versions} changes` : ""}
        </span>
        <span>·</span>
        {cleaned ? null : (
          <>
            <button type="button" className={link} onClick={onToggleOriginal}>
              {showingOriginal ? "Show edited" : "Show original"}
            </button>
            <span>·</span>
          </>
        )}
        <button type="button" className={link} onClick={onUndo} title="Drop the latest change">
          Undo
        </button>
        <span>·</span>
        {confirming ? (
          <>
            <span>Drop all changes?</span>
            <button
              type="button"
              className={`${link} text-destructive`}
              onClick={() => {
                setConfirming(false);
                onRevert();
              }}
            >
              Revert
            </button>
            <button type="button" className={link} onClick={() => setConfirming(false)}>
              Keep
            </button>
          </>
        ) : (
          <button type="button" className={link} onClick={() => setConfirming(true)}>
            Revert
          </button>
        )}
      </div>
    </div>
  );
}

/** Renders the edited text of every edited reply on the page in place of the original. */
function EditsLayer() {
  const rpc = useRpc<typeof rpcContract>();
  const pluginId = experimental_usePluginId();
  const edits = useEdits();
  const [messages, setMessages] = useState<BoundMessage[]>([]);
  const [originals, setOriginals] = useState<ReadonlySet<string>>(() => new Set());
  const [cleaned, setCleaned] = useState<ReadonlySet<string>>(() => new Set());
  const cleanedRef = useRef<ReadonlySet<string>>(cleaned);
  const binder = useRef<MessageBinder | null>(null);
  const loaded = useRef(new Set<string>());
  const editsRef = useRef(edits);
  const originalsRef = useRef(originals);
  const syncRef = useRef<((fromObserver: boolean) => void) | null>(null);

  const load = useCallback(
    (threads: readonly string[]) => {
      for (const thread of threads) {
        loaded.current.add(thread);
        rpc.call("thread_edits", { threadId: thread }).then(
          ({ items }) => mergeEdits(items),
          (error: unknown) => {
            // Asked again on the next change of the page.
            loaded.current.delete(thread);
            console.warn("[modify-inplace] thread_edits failed", error);
          },
        );
      }
    },
    [rpc],
  );

  // A layout effect, so the first scan hides edited originals before the first paint.
  useLayoutEffect(() => {
    const current = new MessageBinder(pluginId);
    binder.current = current;
    const sync = (fromObserver: boolean) => {
      const { threads, changed, cleaned: nowCleaned } = current.scan(new Set(editsRef.current.keys()));
      const previous = cleanedRef.current;
      const cleanedChanged = previous.size !== nowCleaned.size || [...nowCleaned].some((rowId) => !previous.has(rowId));
      if (cleanedChanged) cleanedRef.current = nowCleaned;
      if (changed || cleanedChanged) {
        const update = () => {
          if (changed) setMessages(current.messages());
          if (cleanedChanged) setCleaned(nowCleaned);
        };
        // From the observer, render before the browser paints.
        if (fromObserver) flushSync(update);
        else update();
      }
      const fresh = [...threads].filter((thread) => !loaded.current.has(thread));
      if (fresh.length > 0) load(fresh);
    };
    syncRef.current = sync;
    sync(false);
    const stop = observeMessages(() => sync(true));
    return () => {
      stop();
      current.dispose();
      binder.current = null;
      syncRef.current = null;
    };
  }, [pluginId, load]);

  useLayoutEffect(() => {
    editsRef.current = edits;
    originalsRef.current = originals;
    syncRef.current?.(false);
    binder.current?.setHidden(new Set([...edits.keys()].filter((rowId) => !originals.has(rowId))));
  }, [edits, originals, messages]);

  useRealtime(UPDATES_CHANNEL, (payload) => {
    const update = parseUpdate(payload);
    if (update) mergeEdits([update.message]);
  });

  // Signals sent while the connection was down are lost: ask again.
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection;
    if (connection === "connected" && previous === "reconnecting") load([...loaded.current]);
  }, [connection, load]);

  // "Copy message" copies the edited text while it is shown.
  useEffect(
    () =>
      interceptCopy({
        rowIdOf: (element) => {
          const rowId = rowKeyOf(element)?.rowId ?? null;
          if (rowId === null || !binder.current?.has(rowId) || originalsRef.current.has(rowId)) return null;
          return rowId;
        },
        textFor: (rowId) => editsRef.current.get(rowId)?.text ?? null,
        copy: (text) => {
          experimental_copyToClipboard({ text }).then(
            (copied) => (copied ? toast.success("Copied") : toast.error("Failed to copy")),
            () => toast.error("Failed to copy"),
          );
        },
      }),
    [],
  );

  const toggleOriginal = (rowId: string) =>
    setOriginals((previous) => {
      const next = new Set(previous);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });

  const change = (method: "undo" | "revert", item: EditedMessage) => {
    rpc.call(method, { threadId: item.threadId, rowId: item.rowId }).then(
      (state) => mergeEdits([state]),
      (error: unknown) => toast.error(`Could not ${method}: ${errorText(error)}`),
    );
  };

  return (
    <>
      {messages.map(({ rowId, container }) => {
        const item = edits.get(rowId);
        if (!item) return null;
        return createPortal(
          <EditedReply
            item={item}
            cleaned={cleaned.has(rowId)}
            showingOriginal={originals.has(rowId)}
            onToggleOriginal={() => toggleOriginal(rowId)}
            onUndo={() => change("undo", item)}
            onRevert={() => change("revert", item)}
          />,
          container,
          rowId,
        );
      })}
    </>
  );
}

// ------------------------------------------------------- the chat window

/** The side panel tab an edit chat moves into. */
const PANEL_ACTION = "modify-inplace";
/** Forks whose first edit already put the pill into the thread's composer. */
const pilled = new Set<string>();

function ArchiveIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" />
    </svg>
  );
}

function SidebarIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16M8 10l2 2-2 2" />
    </svg>
  );
}

function HeaderButton({
  label,
  title,
  icon,
  disabled,
  onClick,
}: {
  label: string;
  title: string;
  icon: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className="flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
    >
      {icon}
      {label}
    </button>
  );
}

/** Puts the pill that tells the thread's agent about the edits into its composer, once. */
function addPill(composer: PluginComposerApi | null, threadId: string, pluginId: string) {
  if (!composer) return;
  try {
    const present = composer.draft.mentions.some(
      (mention) => mention.kind === "plugin" && mention.pluginId === pluginId && mention.provider === MENTION_PROVIDER,
    );
    if (present) return;
    composer.insert([{ provider: MENTION_PROVIDER, id: threadId, label: "Edits of replies" }, " "], { at: "end" });
  } catch (error) {
    console.warn("[modify-inplace] could not add the pill", error);
  }
}

/** After the first edit from the chat `forkId`, the pill goes into the thread's composer. */
function usePillOnFirstEdit(forkId: string | null, threadId: string, rowId: string, composer: PluginComposerApi | null) {
  const pluginId = experimental_usePluginId();
  const latestFork = useEdits().get(rowId)?.forkId ?? null;
  useEffect(() => {
    if (!forkId || latestFork !== forkId || pilled.has(forkId)) return;
    pilled.add(forkId);
    addPill(composer, threadId, pluginId);
  }, [forkId, latestFork, composer, threadId, pluginId]);
}

interface Position {
  left: number;
  top: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Below the selection when the window fits there, else above it, else as low as it fits. */
function place(anchor: Anchor | null, width: number, height: number): Position {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (!anchor) return { left: vw - width - 24, top: Math.max(MARGIN, vh - height - 24) };
  const left = clamp(anchor.left, MARGIN, vw - width - MARGIN);
  if (anchor.bottom + MARGIN + height <= vh - MARGIN) return { left, top: anchor.bottom + MARGIN };
  if (anchor.top - MARGIN - height >= MARGIN) return { left, top: anchor.top - MARGIN - height };
  return { left, top: Math.max(MARGIN, vh - height - MARGIN) };
}

function Quote({ text, whole }: { text: string; whole: boolean }) {
  return (
    <div className="rounded-md bg-surface-recessed px-2 py-1.5 text-xs">
      <div className="mb-0.5 text-muted-foreground">{whole ? "The whole reply" : "Selected fragment"}</div>
      <div className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-foreground">{text}</div>
    </div>
  );
}

/** The chat with the forked agent and the latest change it made; shared by the window and the side panel. */
function ChatBody({
  forkId,
  threadId,
  rowId,
  selectedText,
  wholeMessage,
}: {
  forkId: string;
  threadId: string;
  rowId: string;
  selectedText: string;
  wholeMessage: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const item = useEdits().get(rowId);
  const fromThisChat = item !== undefined && item.forkId === forkId;
  return (
    <>
      <ThreadChat
        threadId={forkId}
        variant="compact"
        layout="contained"
        focusRequest={1}
        className="min-h-0 flex-1"
        leadingContent={
          <div className="px-1 pt-2">
            <Quote text={selectedText} whole={wholeMessage} />
          </div>
        }
      />
      <div className="flex min-h-8 shrink-0 items-center gap-1.5 border-t border-border px-3 py-1 text-xs text-muted-foreground">
        {fromThisChat ? (
          <>
            <span className="min-w-0 flex-1 truncate" title={item.summary ?? undefined}>
              Changed: {item.summary ?? "the reply"}
            </span>
            <button
              type="button"
              className="shrink-0 cursor-pointer underline decoration-dotted underline-offset-2 hover:text-foreground"
              onClick={() =>
                rpc.call("undo", { threadId, rowId }).then(
                  (state) => mergeEdits([state]),
                  (cause: unknown) => toast.error(`Could not undo: ${errorText(cause)}`),
                )
              }
            >
              Undo
            </button>
          </>
        ) : (
          <span className="flex-1">The reply changes on screen when the agent applies an edit.</span>
        )}
      </div>
    </>
  );
}

/** Archives the fork of an edit chat; resolves true when the chat is archived or will be once its turn ends. */
function useArchive(forkId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [archiving, setArchiving] = useState(false);
  const archive = useCallback(async () => {
    if (!forkId) return true;
    setArchiving(true);
    try {
      await rpc.call("archive", { forkId });
      return true;
    } catch (cause) {
      toast.error(`Could not archive the chat: ${errorText(cause)}`);
      return false;
    } finally {
      setArchiving(false);
    }
  }, [rpc, forkId]);
  return { archive, archiving };
}

function FloatingChat({ request, zIndex }: { request: EditRequest; zIndex: number }) {
  const rpc = useRpc<typeof rpcContract>();
  const scope = usePortalScopeProps();
  const compact = useIsCompactViewport();
  const [forkId, setForkId] = useState<string | null>(null);
  const [remark, setRemark] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const width = Math.min(WINDOW_WIDTH, window.innerWidth - 2 * MARGIN);
  const height = Math.min(WINDOW_HEIGHT, window.innerHeight - 2 * MARGIN);
  /** Where the user dragged the window; until then it follows the selection. */
  const [dragged, setDragged] = useState<Position | null>(null);
  const windowRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const { archive, archiving } = useArchive(forkId);
  const close = () => closeEditor(request.key);

  usePillOnFirstEdit(forkId, request.threadId, request.rowId, request.composer);

  const send = async () => {
    const text = remark.trim();
    if (!text || sending) return;
    setSending(true);
    setError(null);
    try {
      const started = await rpc.call("start", {
        threadId: request.threadId,
        rowId: request.rowId,
        sourceSeqEnd: request.sourceSeqEnd,
        selectedText: request.selectedText,
        rewriteText: request.rewriteText,
        remark: text,
      });
      setForkId(started.forkId);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSending(false);
    }
  };

  const archiveAndClose = async () => {
    if (await archive()) close();
  };

  const moveToSidebar = () => {
    if (!forkId) return;
    const params: PanelParams = {
      forkId,
      threadId: request.threadId,
      rowId: request.rowId,
      selectedText: request.selectedText.slice(0, 4_000),
      wholeMessage: request.wholeMessage,
    };
    const opened = request.openPanel?.({ actionId: PANEL_ACTION, title: "Modify inplace", params }) ?? false;
    if (opened) close();
    else toast.error("This view has no side panel. Open the thread to move the chat there.");
  };

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (compact || event.button !== 0 || (event.target as Element).closest("button")) return;
    const rect = windowRef.current?.getBoundingClientRect();
    if (!rect) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
  };
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const h = windowRef.current?.getBoundingClientRect().height ?? height;
    setDragged({
      left: clamp(event.clientX - drag.current.dx, MARGIN, window.innerWidth - width - MARGIN),
      top: clamp(event.clientY - drag.current.dy, MARGIN, window.innerHeight - h - MARGIN),
    });
  };
  const endDrag = () => {
    drag.current = null;
  };

  // The chat is taller than the first form: keep the whole window on screen.
  const phaseHeight = forkId ? height : COMPOSE_HEIGHT;
  const position = dragged
    ? { left: dragged.left, top: clamp(dragged.top, MARGIN, window.innerHeight - phaseHeight - MARGIN) }
    : place(request.anchor, width, phaseHeight);
  const style = compact
    ? { zIndex, left: MARGIN, right: MARGIN, bottom: MARGIN, height: forkId ? "70vh" : undefined }
    : { zIndex, ...position, width, height: forkId ? height : undefined };

  return (
    <div
      {...scope}
      {...{ [WINDOW_ATTR]: "" }}
      ref={windowRef}
      role="dialog"
      aria-label="Modify inplace"
      className="fixed flex flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground shadow-xl"
      style={style}
      onPointerDownCapture={() => raiseEditor(request.key)}
    >
      <div
        className={`flex h-9 shrink-0 select-none items-center gap-1 border-b border-border pl-3 pr-1 text-sm ${compact ? "" : "cursor-move"}`}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <PencilIcon className="size-4 text-muted-foreground" />
        <span className="ml-1 font-medium">Modify inplace</span>
        <span className="flex-1" />
        {forkId ? (
          <>
            <HeaderButton
              label="To sidebar"
              title="Move this chat to the thread's right panel"
              icon={<SidebarIcon className="size-4" />}
              onClick={moveToSidebar}
            />
            <HeaderButton
              label={archiving ? "Archiving…" : "Archive"}
              title="End this chat and archive it; the edits stay"
              icon={<ArchiveIcon className="size-4" />}
              disabled={archiving}
              onClick={() => void archiveAndClose()}
            />
          </>
        ) : (
          <button
            type="button"
            aria-label="Cancel"
            title="Cancel"
            className="flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
            onClick={close}
          >
            <CloseIcon className="size-4" />
          </button>
        )}
      </div>
      {forkId ? (
        <ChatBody
          forkId={forkId}
          threadId={request.threadId}
          rowId={request.rowId}
          selectedText={request.selectedText}
          wholeMessage={request.wholeMessage}
        />
      ) : (
        <div className="flex flex-col gap-2 p-3">
          <Quote text={request.selectedText} whole={request.wholeMessage} />
          <textarea
            autoFocus
            rows={3}
            value={remark}
            disabled={sending}
            onChange={(event) => setRemark(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                close();
              } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder="What should change? For example: explain this in simpler words; this is wrong, we use X"
            className="w-full resize-none rounded-md border border-input bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
          {error ? <div className="text-xs text-destructive">{error}</div> : null}
          <div className="flex items-center gap-2">
            <span className="mr-auto text-xs text-muted-foreground">The agent changes this reply; no new message.</span>
            <Button variant="ghost" size="sm" onClick={close}>
              Cancel
            </Button>
            <Button size="sm" disabled={!remark.trim() || sending} onClick={() => void send()}>
              {sending ? "Starting…" : "Send"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Every open window; each one is a separate chat, so edits can run in parallel. */
function EditWindows() {
  const windows = useEditWindows();
  // Below host dialogs and menus (z-50), so they still open over the windows.
  const ranks = [...windows].sort((a, b) => a.z - b.z).map((request) => request.key);
  return (
    <>
      {windows.map((request) => (
        <FloatingChat key={request.key} request={request} zIndex={40 + Math.min(9, ranks.indexOf(request.key))} />
      ))}
    </>
  );
}

// ---------------------------------------------------------- the side panel

/** Panel tab params are persisted and untrusted: check them. */
function parsePanelParams(params: unknown): PanelParams | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const value = params as Record<string, unknown>;
  const strings = ["forkId", "threadId", "rowId", "selectedText"] as const;
  if (strings.some((key) => typeof value[key] !== "string" || !value[key])) return null;
  return {
    forkId: value.forkId as string,
    threadId: value.threadId as string,
    rowId: value.rowId as string,
    selectedText: value.selectedText as string,
    wholeMessage: value.wholeMessage === true,
  };
}

/** An edit chat moved into the thread's right panel. */
function EditPanel({ params }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const chat = parsePanelParams(params);
  const forkId = chat?.forkId ?? null;
  const [archived, setArchived] = useState<boolean | null>(null);
  const { archive, archiving } = useArchive(forkId);

  usePillOnFirstEdit(forkId, chat?.threadId ?? "", chat?.rowId ?? "", composer);

  useEffect(() => {
    if (!forkId) return;
    let live = true;
    rpc.call("session", { forkId }).then(
      (state) => live && setArchived(state.archived || !state.known),
      () => live && setArchived(false),
    );
    return () => {
      live = false;
    };
  }, [rpc, forkId]);

  if (!chat) {
    return <div className="p-3 text-sm text-muted-foreground">This tab lost its edit chat.</div>;
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border pl-3 pr-1 text-sm">
        <PencilIcon className="size-4 text-muted-foreground" />
        <span className="ml-1 font-medium">Modify inplace</span>
        <span className="flex-1" />
        {archived === false ? (
          <HeaderButton
            label={archiving ? "Archiving…" : "Archive"}
            title="End this chat and archive it; the edits stay"
            icon={<ArchiveIcon className="size-4" />}
            disabled={archiving}
            onClick={() => void archive().then((done) => done && setArchived(true))}
          />
        ) : null}
      </div>
      {archived ? (
        <>
          <div className="shrink-0 border-b border-border bg-surface-recessed px-3 py-1.5 text-xs text-muted-foreground">
            This chat is archived; its edits stay. You can close this tab.
          </div>
          <ThreadChat threadId={chat.forkId} variant="timeline" layout="contained" className="min-h-0 flex-1" />
        </>
      ) : (
        <ChatBody
          forkId={chat.forkId}
          threadId={chat.threadId}
          rowId={chat.rowId}
          selectedText={chat.selectedText}
          wholeMessage={chat.wholeMessage}
        />
      )}
    </div>
  );
}

function Overlay() {
  return (
    <>
      <EditsLayer />
      <EditWindows />
    </>
  );
}

export default definePluginApp((app) => {
  app.slots.messageAction({ id: "modify-inplace", title: "Modify inplace", run: runAction });
  app.slots.experimental_appOverlay({ id: "modify-inplace", component: Overlay });
  app.slots.experimental_threadHeaderAction({ id: "modify-inplace-file-opener", title: "Modify inplace file links", component: ThreadFileOpener });
  app.slots.threadPanelAction({
    id: PANEL_ACTION,
    title: "Modify inplace",
    component: EditPanel,
    layout: "flush",
    run() {
      toast.info("Select text in an agent reply and choose Modify inplace in the menu.");
    },
  });
});
