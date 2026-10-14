import { useAtomValue } from "jotai";
import type { NavigationLabels } from "../../shared/groups.js";
import { navigationLabelsAtom } from "../preferences/atoms.js";

/**
 * bb draws the navigation rail itself and gives plugins no hook for it, so
 * captions go in through CSS on the rail's markup: `data-testid` on the rail,
 * `data-nav-rail-item` on each plugin and bb item, and `aria-label` on every
 * button. If bb changes that markup, the rail falls back to bare icons.
 */
const RAIL = '[data-testid="app-nav-rail"] nav';

/** Rail buttons without a data-nav-rail-item, by their navigationLabels id. */
const FIXED_BUTTONS: Record<string, string> = {
  "__bb__/home": `${RAIL} button[aria-label="Home"]`,
  "__bb__/more": `${RAIL} button[aria-label="More"]`,
  "__bb__/settings": `${RAIL} button[aria-label^="Settings"]`,
};

const BASE_CSS = `
${RAIL} button[aria-label] {
  height: auto;
  min-height: var(--bb-sidebar-control-size);
  width: calc(var(--bb-sidebar-control-size) + 22px);
  flex-direction: column;
  gap: 3px;
  padding: 5px 0 4px;
}
${RAIL} button[aria-label]::after {
  content: attr(aria-label);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  font-weight: 450;
  line-height: 1;
}
${FIXED_BUTTONS["__bb__/settings"]}::after {
  content: "Settings";
}
`;

function cssString(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&").replace(/[\n\r]/g, " ")}"`;
}

export function navRailLabelsCss(labels: NavigationLabels): string {
  const custom = Object.entries(labels).map(([itemId, label]) => {
    const button =
      FIXED_BUTTONS[itemId] ??
      `${RAIL} [data-nav-rail-item=${cssString(itemId)}] button`;
    return `${button}::after { content: ${cssString(label)}; }`;
  });
  return [BASE_CSS, ...custom].join("\n");
}

/** Captions under the navigation rail icons; see `navRailLabelsCss`. */
export function NavRailLabels() {
  const labels = useAtomValue(navigationLabelsAtom);
  return <style>{navRailLabelsCss(labels)}</style>;
}
