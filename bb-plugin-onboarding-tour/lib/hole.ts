// The dimmed layer with a rounded hole over the target. An SVG path with an
// even-odd fill: robust on phones, where a huge box-shadow gets clipped by
// the compositor. The hole glides between targets with a frame-rate
// independent easing, driven by the tour's single frame loop.
import type { Rect } from "./targets";

export interface Hole extends Rect {
  radius: number;
}

const f = (value: number) => (Math.round(value * 10) / 10).toString();

/** The whole viewport, minus a rounded rectangle when the hole has a size. */
export function dimPath(viewport: { width: number; height: number }, hole: Hole | null): string {
  const outer = `M0 0H${f(viewport.width)}V${f(viewport.height)}H0Z`;
  if (!hole || hole.width < 1 || hole.height < 1) return outer;
  const r = Math.max(0, Math.min(hole.radius, hole.width / 2, hole.height / 2));
  const { x, y, width: w, height: h } = hole;
  return (
    `${outer}M${f(x + r)} ${f(y)}H${f(x + w - r)}A${f(r)} ${f(r)} 0 0 1 ${f(x + w)} ${f(y + r)}` +
    `V${f(y + h - r)}A${f(r)} ${f(r)} 0 0 1 ${f(x + w - r)} ${f(y + h)}` +
    `H${f(x + r)}A${f(r)} ${f(r)} 0 0 1 ${f(x)} ${f(y + h - r)}` +
    `V${f(y + r)}A${f(r)} ${f(r)} 0 0 1 ${f(x + r)} ${f(y)}Z`
  );
}

/** A zero-size hole at the centre: everything dimmed, ready to open anywhere. */
export function closedHole(viewport: { width: number; height: number }): Hole {
  return { x: viewport.width / 2, y: viewport.height / 2, width: 0, height: 0, radius: 12 };
}

/**
 * Move `current` towards `target`; `dt` in milliseconds. `tau` is the time
 * constant: after `tau` ms about 63% of the way is covered. Snaps when close.
 */
export function approach(current: Hole, target: Hole, dt: number, tau = 85): Hole {
  const k = tau <= 0 ? 1 : 1 - Math.exp(-Math.max(0, dt) / tau);
  const next: Hole = {
    x: current.x + (target.x - current.x) * k,
    y: current.y + (target.y - current.y) * k,
    width: current.width + (target.width - current.width) * k,
    height: current.height + (target.height - current.height) * k,
    radius: current.radius + (target.radius - current.radius) * k,
  };
  const close =
    Math.abs(next.x - target.x) < 0.3 &&
    Math.abs(next.y - target.y) < 0.3 &&
    Math.abs(next.width - target.width) < 0.3 &&
    Math.abs(next.height - target.height) < 0.3;
  return close ? { ...target } : next;
}

export function sameHole(a: Hole, b: Hole): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.radius === b.radius;
}
