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
  row: Element;
  markdown: HTMLElement;
  container: HTMLElement;
}

/** The message's own Markdown, not the rewrite rendered inside our container. */
function originalMarkdown(row: Element): HTMLElement | null {
  for (const element of row.querySelectorAll<HTMLElement>(MARKDOWN_SELECTOR)) {
    if (!element.closest(`[${CONTAINER_ATTR}]`)) return element;
  }
  return null;
}

export class MessageBinder {
  private readonly entries = new Map<string, Entry>();
  private shown = new Set<string>();

  constructor(
    private readonly threadId: string,
    private readonly owner: string,
    private readonly pluginId: string,
  ) {}

  /** Binds every assistant message of the thread on screen. Returns whether the containers changed. */
  scan(): boolean {
    let changed = false;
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
      if (!entry || entry.row !== row || !row.contains(entry.container)) {
        if (entry) this.release(entry);
        const container = document.createElement("div");
        container.setAttribute(CONTAINER_ATTR, this.owner);
        // Plugin styles apply inside elements marked with the plugin id.
        container.setAttribute("data-bb-plugin", this.pluginId);
        entry = { row, markdown, container };
        this.entries.set(rowId, entry);
        changed = true;
      } else if (entry.markdown !== markdown) {
        entry.markdown.removeAttribute(HIDDEN_ATTR);
        entry.markdown = markdown;
      }
      if (markdown.nextElementSibling !== entry.container) markdown.after(entry.container);
      this.apply(rowId, entry);
    }
    for (const [rowId, entry] of this.entries) {
      if (present.has(rowId)) continue;
      this.release(entry);
      this.entries.delete(rowId);
      changed = true;
    }
    return changed;
  }

  messages(): BoundMessage[] {
    return [...this.entries].map(([rowId, entry]) => ({ rowId, container: entry.container }));
  }

  rowIds(): string[] {
    return [...this.entries.keys()];
  }

  has(rowId: string): boolean {
    return this.entries.has(rowId);
  }

  /** Hides the originals of `rowIds` and shows the rest. */
  setShown(rowIds: Set<string>) {
    this.shown = rowIds;
    for (const [rowId, entry] of this.entries) this.apply(rowId, entry);
  }

  dispose() {
    for (const entry of this.entries.values()) this.release(entry);
    this.entries.clear();
  }

  private apply(rowId: string, entry: Entry) {
    if (this.shown.has(rowId)) entry.markdown.setAttribute(HIDDEN_ATTR, "");
    else entry.markdown.removeAttribute(HIDDEN_ATTR);
  }

  private release(entry: Entry) {
    entry.container.remove();
    entry.markdown.removeAttribute(HIDDEN_ATTR);
  }
}

/**
 * Calls `onChange` (debounced) when the page changes outside our containers:
 * messages appear, stream, or scroll into the rendered window. Returns a stop
 * function.
 */
export function observeMessages(onChange: () => void): () => void {
  let timer: number | null = null;
  const observer = new MutationObserver((records) => {
    const outside = records.some((record) => {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      return !target?.closest(`[${CONTAINER_ATTR}]`);
    });
    if (!outside || timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      onChange();
    }, 120);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => {
    observer.disconnect();
    if (timer !== null) window.clearTimeout(timer);
  };
}
