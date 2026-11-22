// bb-plugin-clean-answers — the "clean answers" checkbox in the thread header.
//
// While it is checked, every assistant message on screen gets its rewrite
// from the server (cached, or streamed as the model writes it), shown in
// place of the original. Unchecking it puts the originals back.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { toast } from "sonner";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_FileLink as FileLink,
  experimental_usePluginId,
  Markdown,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type PluginThreadHeaderActionProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { Checkbox } from "@/components/ui/checkbox";
import { interceptCopy } from "@/lib/copy";
import { MessageBinder, observeMessages, type BoundMessage } from "@/lib/dom";
import { useMessageLinks, type MessageLinks } from "@/lib/message-links";
import { assistantRowKey, UPDATES_CHANNEL, type RewriteItem, type UpdatePayload } from "@/lib/rows";
import "./app.css";

const STATUSES = new Set(["waiting", "queued", "running", "done", "skipped", "error"]);

/** Realtime payloads are untrusted: check the shape before use. */
function parseUpdate(payload: unknown): UpdatePayload | null {
  if (!payload || typeof payload !== "object") return null;
  const update = payload as Record<string, unknown>;
  if (typeof update.threadId !== "string") return null;
  if (update.kind === "enabled" && typeof update.enabled === "boolean") {
    return { threadId: update.threadId, kind: "enabled", enabled: update.enabled };
  }
  if (update.kind !== "item" || !update.item || typeof update.item !== "object") return null;
  const item = update.item as Record<string, unknown>;
  if (typeof item.rowId !== "string" || typeof item.status !== "string" || !STATUSES.has(item.status)) return null;
  return {
    threadId: update.threadId,
    kind: "item",
    item: {
      rowId: item.rowId,
      status: item.status as RewriteItem["status"],
      text: typeof item.text === "string" ? item.text : null,
      error: typeof item.error === "string" ? item.error : null,
    },
  };
}

/** The skill file with the rewrite rules, on the bb server's machine. */
interface SkillFile {
  hostId: string;
  path: string;
}

/** The rewrite replaces the original once it has text. */
function hasText(item: RewriteItem | undefined): item is RewriteItem & { text: string } {
  return !!item?.text && (item.status === "running" || item.status === "done");
}

function shownOf(items: ReadonlyMap<string, RewriteItem>): Map<string, "streaming" | "done"> {
  const shown = new Map<string, "streaming" | "done">();
  for (const item of items.values()) {
    if (hasText(item)) shown.set(item.rowId, item.status === "running" ? "streaming" : "done");
  }
  return shown;
}

/**
 * Finished rewrites by thread, kept for the page's lifetime. Opening a thread
 * again, or checking the box again, shows them at once instead of the
 * originals while the server answers.
 */
const finished = new Map<string, Map<string, RewriteItem>>();

function remember(threadId: string, list: RewriteItem[]) {
  let thread = finished.get(threadId);
  if (!thread) finished.set(threadId, (thread = new Map()));
  for (const item of list) {
    if (item.status === "done") thread.set(item.rowId, item);
    else thread.delete(item.rowId);
  }
}

function Caption({ children, tone }: { children: ReactNode; tone?: "error" }) {
  return (
    <div className={tone === "error" ? "mt-1 text-xs text-destructive" : "mt-1 text-xs text-muted-foreground"}>
      {children}
    </div>
  );
}

function SkillLink({ skill }: { skill: SkillFile | null }) {
  if (!skill) return null;
  return (
    <>
      {" · "}
      <FileLink
        target={{ kind: "host", hostId: skill.hostId, path: skill.path }}
        className="underline decoration-dotted underline-offset-2 hover:text-foreground"
        title={skill.path}
      >
        clean-answers skill
      </FileLink>
    </>
  );
}

function Rewrite({
  item,
  skill,
  links,
  onRetry,
}: {
  item: RewriteItem | undefined;
  skill: SkillFile | null;
  links: MessageLinks;
  onRetry: () => void;
}) {
  if (!item || item.status === "skipped") return null;
  if (hasText(item)) {
    return (
      <div>
        <div onClickCapture={links.onClickCapture}>
          <Markdown content={item.text} experimental_document={links.document} />
        </div>
        <Caption>
          {item.status === "running" ? "Clean answer · rewriting…" : "Clean answer"}
          <SkillLink skill={skill} />
        </Caption>
      </div>
    );
  }
  if (item.status === "error") {
    return (
      <Caption tone="error">
        Clean answer failed: {item.error ?? "unknown error"}.{" "}
        <button type="button" className="underline" onClick={onRetry}>
          Retry
        </button>
      </Caption>
    );
  }
  return <Caption>{item.status === "waiting" ? "Clean answer · after the reply ends" : "Clean answer · queued"}</Caption>;
}

/** Binds the thread's messages on screen and renders their rewrites into them. */
function CleanOverlay({ threadId, skill }: { threadId: string; skill: SkillFile | null }) {
  const rpc = useRpc<typeof rpcContract>();
  const pluginId = experimental_usePluginId();
  const owner = useId();
  const links = useMessageLinks(threadId);
  const [items, setItems] = useState<ReadonlyMap<string, RewriteItem>>(() => new Map(finished.get(threadId)));
  const [messages, setMessages] = useState<BoundMessage[]>([]);
  const binder = useRef<MessageBinder | null>(null);
  const requested = useRef(new Set<string>());
  const itemsRef = useRef(items);

  const merge = useCallback((list: RewriteItem[]) => {
    remember(threadId, list);
    setItems((previous) => {
      const next = new Map(previous);
      for (const item of list) next.set(item.rowId, item);
      return next;
    });
  }, [threadId]);

  const request = useCallback(
    (rowIds: string[]) => {
      for (let start = 0; start < rowIds.length; start += 200) {
        const chunk = rowIds.slice(start, start + 200);
        rpc.call("rewrites", { threadId, rowIds: chunk }).then(
          ({ items: list }) => merge(list),
          (error: unknown) => {
            // Asked again on the next change of the page.
            for (const rowId of chunk) requested.current.delete(rowId);
            console.warn("[clean-answers] rewrites failed", error);
          },
        );
      }
    },
    [rpc, threadId, merge],
  );

  // A layout effect, so the first scan hides cached originals before the first paint.
  useLayoutEffect(() => {
    const current = new MessageBinder(threadId, owner, pluginId);
    binder.current = current;
    current.setShown(shownOf(itemsRef.current));
    let observing = false;
    const sync = () => {
      if (current.scan()) {
        // From the observer, render the new containers before the browser paints.
        if (observing) flushSync(() => setMessages(current.messages()));
        else setMessages(current.messages());
      }
      const fresh = current.rowIds().filter((rowId) => !requested.current.has(rowId));
      if (fresh.length === 0) return;
      for (const rowId of fresh) requested.current.add(rowId);
      request(fresh);
    };
    sync();
    observing = true;
    const stop = observeMessages(sync);
    return () => {
      stop();
      current.dispose();
      binder.current = null;
      requested.current.clear();
    };
  }, [threadId, owner, pluginId, request]);

  // Hide an original only once its rewrite has text to show.
  useLayoutEffect(() => {
    itemsRef.current = items;
    binder.current?.setShown(shownOf(items));
  }, [items, messages]);

  // "Copy message" copies the rewrite while it is shown.
  useEffect(
    () =>
      interceptCopy({
        rowIdOf: (element) => {
          const row = element.closest("[data-timeline-row-id]");
          const rowId = row ? assistantRowKey(row.getAttribute("data-timeline-row-id") ?? "", threadId) : null;
          return rowId !== null && binder.current?.has(rowId) ? rowId : null;
        },
        textFor: (rowId) => {
          const item = itemsRef.current.get(rowId);
          return hasText(item) ? item.text : null;
        },
        copy: (text) => {
          experimental_copyToClipboard({ text }).then(
            (copied) => (copied ? toast.success("Copied") : toast.error("Failed to copy")),
            () => toast.error("Failed to copy"),
          );
        },
      }),
    [threadId],
  );

  useRealtime(UPDATES_CHANNEL, (payload) => {
    const update = parseUpdate(payload);
    if (update?.kind === "item" && update.threadId === threadId && requested.current.has(update.item.rowId)) {
      merge([update.item]);
    }
  });

  // Finished rewrites of messages above the screen, so they show at once on scroll.
  useEffect(() => {
    rpc.call("prefetch", { threadId }).then(
      ({ items: list }) => merge(list),
      (error: unknown) => console.warn("[clean-answers] prefetch failed", error),
    );
  }, [rpc, threadId, merge]);

  // Signals sent while the connection was down are lost: ask again.
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection;
    if (connection === "connected" && previous === "reconnecting") request([...requested.current]);
  }, [connection, request]);

  const retry = useCallback(
    (rowId: string) => {
      rpc.call("retry", { threadId, rowId }).then(
        (item) => merge([item]),
        (error: unknown) => console.warn("[clean-answers] retry failed", error),
      );
    },
    [rpc, threadId, merge],
  );

  return (
    <>
      {messages.map(({ rowId, container }) =>
        createPortal(
          <Rewrite item={items.get(rowId)} skill={skill} links={links} onRetry={() => retry(rowId)} />,
          container,
          rowId,
        ),
      )}
    </>
  );
}

function CleanAnswersToggle({ threadId, isCompactViewport }: PluginThreadHeaderActionProps) {
  const rpc = useRpc<typeof rpcContract>();
  const id = useId();
  const [enabled, setEnabled] = useState(false);
  const [skill, setSkill] = useState<SkillFile | null>(null);

  useEffect(() => {
    let live = true;
    rpc.call("state", { threadId }).then(
      (state) => {
        if (!live) return;
        setEnabled(state.enabled);
        setSkill(state.skill);
      },
      (error: unknown) => console.warn("[clean-answers] state failed", error),
    );
    return () => {
      live = false;
    };
  }, [rpc, threadId]);

  useRealtime(UPDATES_CHANNEL, (payload) => {
    const update = parseUpdate(payload);
    if (update?.kind === "enabled" && update.threadId === threadId) setEnabled(update.enabled);
  });

  const toggle = (next: boolean) => {
    setEnabled(next);
    rpc.call("set_enabled", { threadId, enabled: next }).catch((error: unknown) => {
      setEnabled(!next);
      console.warn("[clean-answers] toggle failed", error);
    });
  };

  return (
    <>
      <label
        htmlFor={id}
        title="Show the agent's answers rewritten by the rules of the clean-answers skill"
        className="flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground"
      >
        <Checkbox id={id} checked={enabled} onCheckedChange={(checked) => toggle(checked === true)} />
        {isCompactViewport ? "clean" : "clean answers"}
      </label>
      {enabled ? <CleanOverlay key={threadId} threadId={threadId} skill={skill} /> : null}
    </>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderAction({
    id: "clean-answers",
    title: "Clean answers",
    component: CleanAnswersToggle,
  });
});
