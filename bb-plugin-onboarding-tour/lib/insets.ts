import type { Insets } from "@/lib/placement";

const px = (value: string) => parseFloat(value) || 0;

export function readInsets(probe: Element | null, win: Window): Insets {
  const style = probe ? win.getComputedStyle(probe) : null;
  const insets: Insets = {
    top: style ? px(style.paddingTop) : 0,
    right: style ? px(style.paddingRight) : 0,
    bottom: style ? px(style.paddingBottom) : 0,
    left: style ? px(style.paddingLeft) : 0,
  };
  const visual = win.visualViewport;
  if (visual && visual.height > 0) {
    insets.bottom = Math.max(insets.bottom, Math.round(win.innerHeight - (visual.height + visual.offsetTop)));
  }
  return insets;
}
