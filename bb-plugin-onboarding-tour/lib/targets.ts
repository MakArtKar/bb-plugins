// Find the element a step points at, and decide whether it is really visible.

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResolvedTarget {
  selector: string;
  /** The first matched element; the spotlight follows it. */
  element: Element;
  /** Every matched element ("all:" selectors spotlight their union). */
  elements: Element[];
}

/** Marks every node the tour adds, so hit tests can look through them. */
export const TOUR_ATTRIBUTE = "data-bb-onboarding-tour";

/** Phone-width screens get a bottom-anchored bubble and other targets. */
export const COMPACT_MAX_WIDTH = 640;

export function isCompactViewport(width: number): boolean {
  return width < COMPACT_MAX_WIDTH;
}

function isTourNode(node: Element): boolean {
  return node.closest(`[${TOUR_ATTRIBUTE}]`) !== null;
}

/**
 * True when the element is on screen and not covered: it has a size, it is
 * not inside an inert or hidden subtree (bb keeps the closed phone sidebar
 * in the page), part of it is inside the viewport, and a hit test at a point
 * of that part lands on it or inside it rather than on something drawn over
 * it. The tour's own nodes are ignored by the hit test.
 */
export function isShown(element: Element, doc: Document = element.ownerDocument): boolean {
  if (!element.isConnected) return false;
  if (element.closest("[inert]") || element.closest('[aria-hidden="true"]')) return false;
  const check = (element as HTMLElement).checkVisibility;
  if (typeof check === "function" && !check.call(element, { visibilityProperty: true, opacityProperty: true })) {
    return false;
  }
  const rect = element.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return false;
  const view = doc.defaultView;
  const vw = view?.innerWidth ?? 0;
  const vh = view?.innerHeight ?? 0;
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  const right = Math.min(rect.right, vw);
  const bottom = Math.min(rect.bottom, vh);
  if (right - left < 1 || bottom - top < 1) return false;
  if (typeof doc.elementsFromPoint !== "function") return true;
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  for (const hit of doc.elementsFromPoint(x, y)) {
    if (isTourNode(hit)) continue;
    return hit === element || element.contains(hit) || hit.contains(element);
  }
  return false;
}

/**
 * The first candidate with a visible match. "all:<selector>" matches every
 * visible element of the selector. A selector the browser cannot parse (an
 * old browser without :has, say) is skipped.
 */
export function resolveTarget(
  candidates: readonly string[],
  doc: Document,
  shown: (element: Element) => boolean = (element) => isShown(element, doc),
): ResolvedTarget | null {
  for (const candidate of candidates) {
    const all = candidate.startsWith("all:");
    const selector = all ? candidate.slice(4) : candidate;
    let matches: Element[];
    try {
      matches = [...doc.querySelectorAll(selector)];
    } catch {
      continue;
    }
    const visible = matches.filter((element) => !isTourNode(element) && shown(element));
    if (visible.length === 0) continue;
    return { selector: candidate, element: visible[0]!, elements: all ? visible : [visible[0]!] };
  }
  return null;
}

/** The candidates for this screen: phone-only ones first on compact screens. */
export function candidatesFor(
  step: { targets: readonly string[]; compactTargets?: readonly string[] },
  compact: boolean,
): string[] {
  if (!compact) return [...step.targets];
  return [...(step.compactTargets ?? []), ...step.targets];
}

/** The bounding box of several rectangles. */
export function unionRect(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const rect of rects) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The target's box on screen, clipped to the viewport, null when gone. */
export function targetRect(target: ResolvedTarget, viewport: { width: number; height: number }): Rect | null {
  const rects = target.elements.filter((element) => element.isConnected).map((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  });
  const union = unionRect(rects);
  if (!union) return null;
  const left = Math.max(union.x, 0);
  const top = Math.max(union.y, 0);
  const right = Math.min(union.x + union.width, viewport.width);
  const bottom = Math.min(union.y + union.height, viewport.height);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Wait until a candidate is visible, or give up after `timeoutMs`. */
export function waitForTarget(
  candidates: readonly string[],
  doc: Document,
  options: { timeoutMs: number; intervalMs?: number; signal?: AbortSignal },
): Promise<ResolvedTarget | null> {
  const interval = options.intervalMs ?? 100;
  const deadline = Date.now() + options.timeoutMs;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: ResolvedTarget | null) => {
      if (timer !== null) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    const attempt = () => {
      timer = null;
      if (options.signal?.aborted) return finish(null);
      const found = candidates.length === 0 ? null : resolveTarget(candidates, doc);
      if (found || candidates.length === 0 || Date.now() >= deadline) return finish(found);
      timer = setTimeout(attempt, interval);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    attempt();
  });
}
