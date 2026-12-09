// The animated fake cursor. It moves with requestAnimationFrame and writes
// only `transform` on its own element, so the app does not re-render or
// re-lay out while it moves.

export interface Point {
  x: number;
  y: number;
}

export interface FrameClock {
  request(callback: (time: number) => void): number;
  cancel(handle: number): void;
  now(): number;
}

export const browserClock: FrameClock = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
  now: () => performance.now(),
};

export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/** A point a little inside the element, where a person would click. */
export function clickPoint(rect: { x: number; y: number; width: number; height: number }): Point {
  return {
    x: rect.x + Math.min(rect.width / 2, Math.max(14, rect.width * 0.3)),
    y: rect.y + rect.height / 2,
  };
}

/**
 * Where the pointer rests when it only points: below and right of the centre
 * of a small element, so the arrow does not hide the icon it points at.
 */
export function pointAt(rect: { x: number; y: number; width: number; height: number }): Point {
  if (rect.width > 64 || rect.height > 64) return clickPoint(rect);
  return { x: rect.x + rect.width * 0.7, y: rect.y + rect.height * 0.74 };
}

export class FakeCursor {
  private position: Point;
  private frame: number | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private cancelMove: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly element: HTMLElement,
    private readonly ripple: HTMLElement,
    private readonly options: { reducedMotion: boolean; clock?: FrameClock; start: Point },
  ) {
    this.position = { ...options.start };
    this.apply();
  }

  get current(): Point {
    return { ...this.position };
  }

  private get clock(): FrameClock {
    return this.options.clock ?? browserClock;
  }

  private apply() {
    this.element.style.transform = `translate3d(${this.position.x.toFixed(1)}px, ${this.position.y.toFixed(1)}px, 0)`;
  }

  show() {
    this.element.dataset.visible = "true";
  }

  hide() {
    this.element.dataset.visible = "false";
  }

  /** Glide to `to`; resolves false when stopped or disposed first. */
  moveTo(to: Point, durationMs = 650): Promise<boolean> {
    this.stop();
    if (this.disposed) return Promise.resolve(false);
    const from = { ...this.position };
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    if (this.options.reducedMotion || distance < 1) {
      this.position = { ...to };
      this.apply();
      return Promise.resolve(true);
    }
    const duration = Math.min(durationMs, 280 + distance * 0.55);
    const start = this.clock.now();
    return new Promise<boolean>((resolve) => {
      this.cancelMove = () => resolve(false);
      const tick = (time: number) => {
        const t = Math.min(1, Math.max(0, (time - start) / duration));
        const k = easeInOutCubic(t);
        this.position = { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
        this.apply();
        if (t < 1) {
          this.frame = this.clock.request(tick);
        } else {
          this.frame = null;
          this.cancelMove = null;
          resolve(true);
        }
      };
      this.frame = this.clock.request(tick);
    });
  }

  /** Press: the pointer dips and a ripple spreads from its tip. */
  click(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const { x, y } = this.position;
    this.ripple.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    this.ripple.dataset.active = "false";
    // Restart the CSS animation: read a layout property of this element only.
    void this.ripple.offsetWidth;
    this.ripple.dataset.active = "true";
    this.element.dataset.pressed = "true";
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(
        () => {
          this.timers.delete(timer);
          this.element.dataset.pressed = "false";
          resolve(!this.disposed);
        },
        this.options.reducedMotion ? 60 : 260,
      );
      this.timers.add(timer);
    });
  }

  /** Stop a running move where it is. */
  stop() {
    if (this.frame !== null) {
      this.clock.cancel(this.frame);
      this.frame = null;
    }
    const cancel = this.cancelMove;
    this.cancelMove = null;
    cancel?.();
  }

  dispose() {
    this.disposed = true;
    this.stop();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.ripple.dataset.active = "false";
  }
}
