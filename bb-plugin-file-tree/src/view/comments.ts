// Delivery of Review line comments to the thread's composer.
//
// A thread panel cannot write to the composer; only components mounted in the
// composer can (useComposer). bb-plugin-file-tree mounts an invisible composer
// action that listens for comments of its thread. The Review view may be
// bundled by another plugin, so the two sides talk through a window event and
// localStorage, not through module state:
// - a comment is dispatched as a window event; the first composer of that
//   thread that hears it marks it handled and appends it to the draft;
// - when no composer of the thread is mounted, the comment waits in
//   localStorage until one mounts.
const EVENT = "bb-file-tree:review-comment";
const PENDING_PREFIX = "bb-file-tree:pending-comments:";

interface CommentEventDetail {
  threadId: string;
  text: string;
  handled: boolean;
}

function readPending(threadId: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PENDING_PREFIX + threadId) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function writePending(threadId: string, texts: string[]) {
  try {
    if (texts.length === 0) localStorage.removeItem(PENDING_PREFIX + threadId);
    else localStorage.setItem(PENDING_PREFIX + threadId, JSON.stringify(texts));
  } catch {
    // Storage unavailable: a queued comment is lost, a delivered one is not affected.
  }
}

/**
 * Sends `text` to the composer of `threadId`. Returns "composer" when a
 * mounted composer took it, else "queued" (it appears when the thread's
 * composer mounts next).
 */
export function sendReviewComment(threadId: string, text: string): "composer" | "queued" {
  const detail: CommentEventDetail = { threadId, text, handled: false };
  window.dispatchEvent(new CustomEvent<CommentEventDetail>(EVENT, { detail }));
  if (detail.handled) return "composer";
  writePending(threadId, [...readPending(threadId), text]);
  return "queued";
}

/**
 * Called by a composer of `threadId`: delivers queued comments now and new
 * ones as they arrive. Returns the unsubscribe function.
 */
export function listenReviewComments(threadId: string, deliver: (text: string) => void): () => void {
  const pending = readPending(threadId);
  if (pending.length > 0) {
    writePending(threadId, []);
    for (const text of pending) deliver(text);
  }
  const onComment = (event: Event) => {
    const detail = (event as CustomEvent<CommentEventDetail>).detail;
    if (!detail || detail.handled || detail.threadId !== threadId) return;
    detail.handled = true;
    deliver(detail.text);
  };
  window.addEventListener(EVENT, onComment);
  return () => window.removeEventListener(EVENT, onComment);
}

/** Appends a comment block to a draft, separated by a blank line. */
export function appendToDraft(draft: string, text: string): string {
  const trimmed = draft.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n\n${text}` : text;
}
