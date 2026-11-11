// Makes bb's "Copy message" copy the text on screen: the rewrite when it is
// shown, the original otherwise.
//
// bb renders the copy action in two places: an icon button in the message's
// action bar, and an item in the "Message actions" menu (on phones the menu
// holds every action). Both copy the original Markdown inside bb's own click
// handler, so the click is caught on the document before it reaches React and
// the rewrite is copied instead.
const COPY_LABEL = "Copy message";
const MENU_BUTTON = 'button[aria-label="Message actions"]';

export interface CopyTargets {
  /** The bound message that contains `element`, or null. */
  rowIdOf: (element: Element) => string | null;
  /** The rewrite shown for `rowId`, or null when the original is shown. */
  textFor: (rowId: string) => string | null;
  copy: (text: string) => void;
}

/** Starts catching copy clicks; returns a function that stops it. */
export function interceptCopy(targets: CopyTargets): () => void {
  /** The message whose actions menu was opened last. */
  let menuRowId: string | null = null;

  const rememberMenu = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest(MENU_BUTTON);
    if (button) menuRowId = targets.rowIdOf(button);
  };

  const onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    let rowId: string | null = null;
    let menuItem: Element | null = null;
    const inline = target.closest(`button[aria-label="${COPY_LABEL}"]`);
    if (inline) {
      rowId = targets.rowIdOf(inline);
    } else {
      const item = target.closest('[role="menuitem"]');
      if (item && item.textContent?.trim() === COPY_LABEL && menuRowId !== null) {
        rowId = menuRowId;
        menuItem = item;
      }
    }
    if (rowId === null) return;
    const text = targets.textFor(rowId);
    if (text === null) return;
    event.preventDefault();
    event.stopPropagation();
    targets.copy(text);
    // bb's handler would have closed the menu; Escape closes it the same way.
    menuItem?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  };

  document.addEventListener("pointerdown", rememberMenu, true);
  document.addEventListener("keydown", rememberMenu, true);
  document.addEventListener("click", onClick, true);
  return () => {
    document.removeEventListener("pointerdown", rememberMenu, true);
    document.removeEventListener("keydown", rememberMenu, true);
    document.removeEventListener("click", onClick, true);
  };
}
