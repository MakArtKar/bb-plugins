// Puts a container after each assistant message of a thread, for the rewrite
// to render into, and hides the original while its rewrite is shown.
//
// React owns the message DOM, so nothing in it is replaced: the container is
// an extra sibling of the message's Markdown, and the original is hidden by an
// attribute that React does not manage (app.css). When React re-renders or
// removes a message, the next scan moves the container or drops it.
import { assistantRowKey } from "./rows";

/** Marks our containers; the value is the binder that owns them. */
export const CONTAINER_ATTR = "data-bb-clean-answers";
/** Hides an original message while its rewrite is shown. */
export const HIDDEN_ATTR = "data-bb-clean-answers-hidden";

const ROW_SELECTOR = "[data-timeline-row-id]";
const MARKDOWN_SELECTOR = "[data-markdown-preview]";

export interface BoundMessage {
  rowId: string;
  container: HTMLElement;
}

interface Entry {
  /** The row and Markdown the container sits in; null while the row is off screen. */
  row: Element | null;
  markdown: HTMLElement | null;
  container: HTMLElement;
}

/** The message's own Markdown, not the rewrite rendered inside our container. */
function originalMarkdown(row: Element): HTMLElement | null {
  for (const element of row.querySelectorAll<HTMLElement>(MARKDOWN_SELECTOR)) {
    if (!element.closest(`[${CONTAINER_ATTR}]`)) return element;
  }
  return null;
}

/**
 * Whether `container` already follows `markdown`, past containers of other
 * plugins (clean-answers, modify-inplace) that bind the same message the same
 * way. Each plugin insisting that its container be the very next sibling
 * would make them swap places forever, each move waking the other's
 * MutationObserver, which freezes the page.
 */
function followsMarkdown(markdown: Element, container: Element): boolean {
  for (let sibling = markdown.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
    if (sibling === container) return true;
    if (!sibling.hasAttribute("data-bb-plugin")) return false;
  }
  return false;
}

export class MessageBinder {
  /**
   * One container per message, kept while the message is off screen: bb
   * renders only the messages near the viewport, and moving the same
   * container back keeps its rendered rewrite, so nothing re-renders.
   */
  private readonly entries = new Map<string, Entry>();
  /** Messages whose rewrite is shown, and whether that rewrite is still streaming. */
  private shown = new Map<string, "streaming" | "done">();

  constructor(
    private readonly threadId: string,
    private readonly owner: string,
    private readonly pluginId: string,
  ) {}

  /** Binds every assistant message of the thread on screen. Returns whether new containers were created. */
  scan(): boolean {
    let created = false;
    const present = new Set<string>();
    for (const row of document.querySelectorAll(ROW_SELECTOR)) {
      const rowId = assistantRowKey(row.getAttribute("data-timeline-row-id") ?? "", this.threadId);
      if (!rowId || present.has(rowId)) continue;
      // The same thread open in another pane has its own binder.
      if (row.querySelector(`[${CONTAINER_ATTR}]:not([${CONTAINER_ATTR}="${CSS.escape(this.owner)}"])`)) continue;
      const markdown = originalMarkdown(row);
      if (!markdown) continue;
      present.add(rowId);

      let entry = this.entries.get(rowId);
      if (!entry) {
        const container = document.createElement("div");
        container.setAttribute(CONTAINER_ATTR, this.owner);
        // Plugin styles apply inside elements marked with the plugin id.
        container.setAttribute("data-bb-plugin", this.pluginId);
        entry = { row: null, markdown: null, container };
        this.entries.set(rowId, entry);
        created = true;
      }
      if (entry.markdown !== markdown) {
        entry.markdown?.removeAttribute(HIDDEN_ATTR);
        entry.markdown = markdown;
      }
      entry.row = row;
      // Hide before the move, so the original and the rewrite never show together.
      this.apply(rowId, entry);
      if (!followsMarkdown(markdown, entry.container)) markdown.after(entry.container);
    }
    for (const [rowId, entry] of this.entries) {
      if (present.has(rowId) || entry.row === null) continue;
      entry.container.remove();
      entry.markdown?.removeAttribute(HIDDEN_ATTR);
      entry.row = null;
      entry.markdown = null;
    }
    return created;
  }

  messages(): BoundMessage[] {
    return [...this.entries].map(([rowId, entry]) => ({ rowId, container: entry.container }));
  }

  rowIds(): string[] {
    return [...this.entries.keys()];
  }

  /** Whether `rowId` is bound and on screen. */
  has(rowId: string): boolean {
    return (this.entries.get(rowId)?.row ?? null) !== null;
  }

  /** Hides the originals of the messages in `shown` and shows the rest. */
  setShown(shown: Map<string, "streaming" | "done">) {
    this.shown = shown;
    for (const [rowId, entry] of this.entries) this.apply(rowId, entry);
  }

  dispose() {
    for (const entry of this.entries.values()) {
      entry.container.remove();
      entry.markdown?.removeAttribute(HIDDEN_ATTR);
    }
    this.entries.clear();
  }

  /** Sets the attribute only when it changes, so observers see no churn. */
  private apply(rowId: string, entry: Entry) {
    const markdown = entry.markdown;
    if (!markdown) return;
    const state = this.shown.get(rowId);
    const hide = state !== undefined;
    if (hide !== markdown.hasAttribute(HIDDEN_ATTR)) {
      // A streaming rewrite starts short: keep the original's height until it
      // is done, so the timeline does not shrink and grow back under the reader.
      if (state === "streaming") entry.container.style.minHeight = `${markdown.offsetHeight}px`;
      markdown.toggleAttribute(HIDDEN_ATTR, hide);
    }
    if (state !== "streaming" && entry.container.style.minHeight) entry.container.style.minHeight = "";
  }
}

/**
 * Calls `onChange` when the page changes outside our containers: messages
 * appear, stream, or scroll into the rendered window. It runs in the
 * observer's microtask, before the browser paints, so a message that scrolls
 * into view never shows its original first. Returns a stop function.
 */
export function observeMessages(onChange: () => void): () => void {
  const observer = new MutationObserver((records) => {
    const outside = records.some((record) => {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      return !target?.closest(`[${CONTAINER_ATTR}]`);
    });
    if (outside) onChange();
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => observer.disconnect();
}
