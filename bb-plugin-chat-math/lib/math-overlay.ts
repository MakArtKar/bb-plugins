// Renders `$...$` in rendered thread messages without touching React's nodes.
//
// React owns the markdown DOM: replacing its text nodes breaks the next
// update (removeChild on a node that is gone). Instead each block with math
// gets a rendered copy inserted right after it, and the original is hidden
// with an attribute React does not manage. When React changes or removes the
// original, the next sync rebuilds or drops the copy. Clicks on links and
// buttons in the copy are forwarded to the same element in the original, so
// bb's own handlers (file links, copy buttons) keep working.
import katex from "katex";
import { splitMath } from "./find-math";

/** Markdown inside thread messages, user and assistant. */
const MESSAGE_MARKDOWN = "[data-message-column] [data-markdown-preview]";
const BLOCKS = "p, li, h1, h2, h3, h4, h5, h6, td, th, dt, dd";
/** Text inside these stays literal, as in markdown. */
const LITERAL = "pre, code, kbd, samp, .katex, script, style, textarea";
const INTERACTIVE = "a, button, [role='button']";

export const SOURCE_ATTR = "data-bb-chat-math-source";
export const COPY_ATTR = "data-bb-chat-math-copy";
const REF_ATTR = "data-bb-chat-math-ref";

interface Overlay {
  copy: HTMLElement;
  /** innerHTML of the original when the copy was built. */
  signature: string;
}

function renderTex(tex: string): HTMLElement | null {
  const span = document.createElement("span");
  try {
    katex.render(tex, span, { throwOnError: true, displayMode: false, output: "htmlAndMathml" });
  } catch {
    return null;
  }
  return span;
}

function textNodes(root: Element): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(LITERAL) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  return nodes;
}

/** Replaces math in the copy's text nodes; returns whether anything rendered. */
function renderMathIn(copy: HTMLElement): boolean {
  let rendered = false;
  for (const node of textNodes(copy)) {
    const parts = splitMath(node.nodeValue ?? "");
    if (parts === null) continue;
    const fragment = document.createDocumentFragment();
    for (const part of parts) {
      if (part.kind === "text") {
        fragment.append(part.value);
        continue;
      }
      const math = renderTex(part.tex);
      if (math === null) {
        fragment.append(part.source);
        continue;
      }
      math.title = part.source;
      fragment.append(math);
      rendered = true;
    }
    node.replaceWith(fragment);
  }
  return rendered;
}

function hasMathCandidate(block: Element): boolean {
  return textNodes(block).some((node) => splitMath(node.nodeValue ?? "") !== null);
}

/** Copy of `block` with math rendered, or null when nothing renders. */
function buildCopy(block: HTMLElement): HTMLElement | null {
  const copy = block.cloneNode(true) as HTMLElement;
  copy.removeAttribute(SOURCE_ATTR);
  copy.setAttribute(COPY_ATTR, "");
  copy.querySelectorAll(`[${COPY_ATTR}], [${SOURCE_ATTR}]`).forEach((node) => {
    // A nested block that already had its own copy: keep only the original.
    if (node.hasAttribute(COPY_ATTR)) node.remove();
    else node.removeAttribute(SOURCE_ATTR);
  });
  copy.querySelectorAll(INTERACTIVE).forEach((node, index) => node.setAttribute(REF_ATTR, String(index)));
  return renderMathIn(copy) ? copy : null;
}

/** Outermost blocks in a message, so nested list items are copied once. */
function topBlocks(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(BLOCKS)].filter((block) => {
    if (block.closest(`[${COPY_ATTR}]`) || block.closest(LITERAL)) return false;
    const parent = block.parentElement?.closest(BLOCKS);
    return !parent || !root.contains(parent);
  });
}

export function startMathOverlay(signal: AbortSignal): () => void {
  const overlays = new Map<HTMLElement, Overlay>();

  function drop(block: HTMLElement) {
    overlays.get(block)?.copy.remove();
    overlays.delete(block);
    block.removeAttribute(SOURCE_ATTR);
  }

  function syncBlock(block: HTMLElement) {
    const signature = block.innerHTML;
    const current = overlays.get(block);
    if (
      current &&
      current.signature === signature &&
      current.copy.isConnected &&
      block.nextElementSibling === current.copy
    ) {
      return;
    }
    drop(block);
    if (!signature.includes("$") || !hasMathCandidate(block)) return;
    const copy = buildCopy(block);
    if (copy === null) return;
    block.after(copy);
    block.setAttribute(SOURCE_ATTR, "");
    overlays.set(block, { copy, signature });
  }

  function syncRoot(root: Element, seen: Set<HTMLElement>) {
    if (!root.textContent?.includes("$")) return;
    for (const block of topBlocks(root)) {
      seen.add(block);
      syncBlock(block);
    }
  }

  /** Syncs `roots`, or every message when null. */
  function sync(roots: Iterable<Element> | null) {
    const seen = new Set<HTMLElement>();
    const scope = roots === null ? null : [...roots].filter((root) => root.isConnected);
    for (const root of scope ?? document.querySelectorAll(MESSAGE_MARKDOWN)) syncRoot(root, seen);
    for (const block of [...overlays.keys()]) {
      const inScope = scope === null || scope.some((root) => root.contains(block));
      if (!block.isConnected || (inScope && !seen.has(block))) drop(block);
    }
    // Copies whose original React already removed or replaced.
    for (const copy of document.querySelectorAll<HTMLElement>(`[${COPY_ATTR}]`)) {
      const source = copy.previousElementSibling as HTMLElement | null;
      if (!source || overlays.get(source)?.copy !== copy) copy.remove();
    }
  }

  // Streaming edits text inside one message, so only that message is synced;
  // anything else (navigation, virtualized rows) syncs every message.
  let dirtyRoots: Set<Element> | null = new Set();
  let scheduled: number | null = null;

  function onMutations(records: MutationRecord[]) {
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      const root = target?.closest(MESSAGE_MARKDOWN);
      if (root) dirtyRoots?.add(root);
      else dirtyRoots = null;
    }
    if (scheduled !== null || signal.aborted) return;
    scheduled = window.setTimeout(() => {
      scheduled = null;
      const roots = dirtyRoots;
      dirtyRoots = new Set();
      observer.disconnect();
      try {
        sync(roots);
      } finally {
        if (!signal.aborted) observe();
      }
    }, 60);
  }

  const observer = new MutationObserver(onMutations);
  function observe() {
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function forwardClick(event: MouseEvent) {
    const target = event.target instanceof Element ? event.target : null;
    const copy = target?.closest<HTMLElement>(`[${COPY_ATTR}]`);
    if (!target || !copy) return;
    const source = copy.previousElementSibling;
    const ref = target.closest(`[${REF_ATTR}]`);
    if (!source || !ref || !copy.contains(ref)) return;
    const original = source.querySelectorAll<HTMLElement>(INTERACTIVE)[Number(ref.getAttribute(REF_ATTR))];
    if (!original) return;
    event.preventDefault();
    event.stopPropagation();
    original.click();
  }

  sync(null);
  observe();
  document.addEventListener("click", forwardClick, true);

  return () => {
    observer.disconnect();
    if (scheduled !== null) window.clearTimeout(scheduled);
    document.removeEventListener("click", forwardClick, true);
    for (const block of [...overlays.keys()]) drop(block);
    document.querySelectorAll(`[${COPY_ATTR}]`).forEach((copy) => copy.remove());
  };
}
