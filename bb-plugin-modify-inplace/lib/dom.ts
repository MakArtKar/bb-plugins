// Puts a container after the Markdown of each edited assistant message, for
// the edited text to render into, and hides the original while it shows.
//
// React owns the message DOM, so nothing in it is replaced: the container is
// an extra sibling of the message's Markdown, and the original is hidden by an
// attribute that React does not manage (app.css). When React re-renders or
// removes a message, the next scan moves the container or drops it.
// The same approach as bb-plugin-clean-answers, for messages of any thread.
import { assistantRowKey } from "./edits";

/** Marks our containers. */
export const CONTAINER_ATTR = "data-bb-modify-inplace";
/** Hides an original message while its edited text is shown. */
export const HIDDEN_ATTR = "data-bb-modify-inplace-hidden";
/** clean-answers hides an original with this while its rewrite shows in its place. */
export const CLEAN_HIDDEN_ATTR = "data-bb-clean-answers-hidden";
/** Marks the edit chat window; its own timeline is not bound. */
export const WINDOW_ATTR = "data-bb-modify-inplace-window";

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

/** The message's own Markdown, not the text rendered inside a plugin container. */
function originalMarkdown(row: Element): HTMLElement | null {
  for (const element of row.querySelectorAll<HTMLElement>(MARKDOWN_SELECTOR)) {
    if (!element.closest(`[${CONTAINER_ATTR}]`) && !element.closest("[data-bb-clean-answers]")) return element;
  }
  return null;
}

/** The message key of a timeline row element, or null for rows that are not assistant messages. */
export function rowKeyOf(element: Element): { threadId: string; rowId: string } | null {
  const row = element.closest(ROW_SELECTOR);
  return row ? assistantRowKey(row.getAttribute("data-timeline-row-id") ?? "") : null;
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
   * One container per edited message, kept while the message is off screen:
   * bb renders only the messages near the viewport, and moving the same
   * container back keeps its rendered text, so nothing re-renders.
   */
  private readonly entries = new Map<string, Entry>();
  /** Edited messages whose edited text replaces the original on screen. */
  private hidden = new Set<string>();

  constructor(private readonly pluginId: string) {}

  /**
   * Binds every message in `edited` that is on screen. Returns the threads
   * seen on the page and whether containers were created or dropped.
   */
  scan(edited: ReadonlySet<string>): { threads: Set<string>; changed: boolean; cleaned: Set<string> } {
    let changed = false;
    const threads = new Set<string>();
    /** Edited messages that clean-answers shows as its rewrite of the edited text. */
    const cleaned = new Set<string>();
    const present = new Set<string>();
    for (const row of document.querySelectorAll(ROW_SELECTOR)) {
      if (row.closest(`[${WINDOW_ATTR}]`)) continue;
      const key = assistantRowKey(row.getAttribute("data-timeline-row-id") ?? "");
      if (!key) continue;
      threads.add(key.threadId);
      // The same message open in a second pane keeps its original.
      if (!edited.has(key.rowId) || present.has(key.rowId)) continue;
      const markdown = originalMarkdown(row);
      if (!markdown) continue;
      present.add(key.rowId);
      if (markdown.hasAttribute(CLEAN_HIDDEN_ATTR)) cleaned.add(key.rowId);

      let entry = this.entries.get(key.rowId);
      if (!entry) {
        const container = document.createElement("div");
        container.setAttribute(CONTAINER_ATTR, "");
        // Plugin styles apply inside elements marked with the plugin id.
        container.setAttribute("data-bb-plugin", this.pluginId);
        entry = { row: null, markdown: null, container };
        this.entries.set(key.rowId, entry);
        changed = true;
      }
      if (entry.markdown !== markdown) {
        entry.markdown?.removeAttribute(HIDDEN_ATTR);
        entry.markdown = markdown;
      }
      entry.row = row;
      // Hide before the move, so the original and the edited text never show together.
      this.apply(key.rowId, entry);
      if (!followsMarkdown(markdown, entry.container)) markdown.after(entry.container);
    }
    for (const [rowId, entry] of this.entries) {
      if (present.has(rowId)) continue;
      entry.container.remove();
      entry.markdown?.removeAttribute(HIDDEN_ATTR);
      entry.row = null;
      entry.markdown = null;
      if (!edited.has(rowId)) {
        this.entries.delete(rowId);
        changed = true;
      }
    }
    return { threads, changed, cleaned };
  }

  messages(): BoundMessage[] {
    return [...this.entries].map(([rowId, entry]) => ({ rowId, container: entry.container }));
  }

  /** Whether `rowId` is bound and on screen. */
  has(rowId: string): boolean {
    return (this.entries.get(rowId)?.row ?? null) !== null;
  }

  /** Hides the originals of the messages in `hidden` and shows the rest. */
  setHidden(hidden: Set<string>) {
    this.hidden = hidden;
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
    const hide = this.hidden.has(rowId);
    if (hide !== markdown.hasAttribute(HIDDEN_ATTR)) markdown.toggleAttribute(HIDDEN_ATTR, hide);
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
      return !target?.closest(`[${CONTAINER_ATTR}], [${WINDOW_ATTR}]`);
    });
    if (outside) onChange();
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    // clean-answers showing or dropping its rewrite of an edited message.
    attributes: true,
    attributeFilter: [CLEAN_HIDDEN_ATTR],
  });
  return () => observer.disconnect();
}
