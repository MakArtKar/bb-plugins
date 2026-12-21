// Keys of the user's keyboard, as Chrome on the Linux server understands them.

const CTRL = 0xffe3;
// The same test noVNC uses: on a Mac it sends Cmd to the server as Alt and Option as Mode_switch.
export const IS_MAC = /mac/i.test(navigator.platform);

/** An X keysym and the DOM code noVNC tracks it by. */
export type Key = readonly [keysym: number, code: string];
export const CTRL_KEY: Key = [CTRL, "ControlLeft"], SHIFT: Key = [0xffe1, "ShiftLeft"], ALT: Key = [0xffe9, "AltLeft"];
const LEFT: Key = [0xff51, "ArrowLeft"], RIGHT: Key = [0xff53, "ArrowRight"];
const HOME: Key = [0xff50, "Home"], END: Key = [0xff57, "End"], BACKSPACE: Key = [0xff08, "Backspace"], DELETE: Key = [0xffff, "Delete"];
const ENTER: Key = [0xff0d, "Enter"];

/** One key press in the remote browser with modifiers held; Shift the user holds is already down there. */
export interface Press { mods: Key[]; key: Key }
export const chord = (mods: Key[], key: Key): Press => ({ mods, key });

// Mac shortcuts with Cmd that bb and macOS keep: quit, hide, minimise, settings.
const MAC_OWN = new Set(["KeyQ", "KeyH", "KeyM", "Comma"]);

/**
 * What a Mac key press with Cmd or Option means in Chrome on Linux:
 * key presses to send, "paste", "local" to leave it to bb, or null to let noVNC send it as it is.
 */
export function macShortcut(event: KeyboardEvent): Press[] | "paste" | "local" | null {
  const { code } = event;
  if (event.metaKey) {
    switch (code) {
      case "ArrowLeft": return [chord([], HOME)];
      case "ArrowRight": return [chord([], END)];
      case "ArrowUp": return [chord([CTRL_KEY], HOME)];
      case "ArrowDown": return [chord([CTRL_KEY], END)];
      case "Backspace": return [chord([SHIFT], HOME), chord([], BACKSPACE)];
      case "Delete": return [chord([SHIFT], END), chord([], DELETE)];
      case "BracketLeft": return [chord([ALT], LEFT)];
      case "BracketRight": return [chord([ALT], RIGHT)];
      case "Enter": return [chord([CTRL_KEY], ENTER)];
      case "Equal": return [chord([CTRL_KEY], [0x3d, code])];
      case "Minus": return [chord([CTRL_KEY], [0x2d, code])];
      case "KeyV": return "paste";
    }
    if (MAC_OWN.has(code)) return "local";
    const letter = /^Key([A-Z])$/.exec(code)?.[1];
    if (letter) return [chord([CTRL_KEY], [(event.shiftKey ? letter : letter.toLowerCase()).charCodeAt(0), code])];
    const digit = /^Digit(\d)$/.exec(code)?.[1];
    if (digit) return [chord([CTRL_KEY], [digit.charCodeAt(0), code])];
    return "local";
  }
  if (event.altKey && !event.ctrlKey) {
    switch (code) {
      case "ArrowLeft": return [chord([CTRL_KEY], LEFT)];
      case "ArrowRight": return [chord([CTRL_KEY], RIGHT)];
      // Chrome on Linux has no paragraph keys; the line's start and end come closest.
      case "ArrowUp": return [chord([], HOME)];
      case "ArrowDown": return [chord([], END)];
      case "Backspace": return [chord([CTRL_KEY], BACKSPACE)];
      case "Delete": return [chord([CTRL_KEY], DELETE)];
    }
  }
  return null;
}

const MODIFIERS: Record<string, string> = { ControlLeft: "Control", ShiftLeft: "Shift", AltLeft: "Alt" };
const playwrightKeys = (mods: string[], code: string) => [...new Set(mods), code].join("+");

/**
 * What a key press means for a tab driven through Playwright: keys to press there, copy or cut,
 * or null to leave it to this page (text and paste arrive through the text field, the rest is bb's).
 */
export function tabKeys(event: KeyboardEvent): { press: string[] } | "copy" | "cut" | null {
  if (event.isComposing || /^(Control|Shift|Alt|Meta|CapsLock|Dead|Process|Unidentified)/.test(event.key)) return null;
  const altGraph = event.getModifierState("AltGraph"), shift = event.shiftKey ? ["Shift"] : [];
  if (IS_MAC ? event.metaKey : event.ctrlKey && !altGraph) {
    if (event.code === "KeyC") return "copy";
    if (event.code === "KeyX") return "cut";
    if (event.code === "KeyV") return null;
  }
  if (IS_MAC) {
    const action = macShortcut(event);
    if (Array.isArray(action)) return { press: action.map(({ mods, key }) => playwrightKeys([...mods.map(([, code]) => MODIFIERS[code]!), ...shift], key[1])) };
    if (action !== null) return null;
  } else if (event.metaKey) return null;
  const control = event.ctrlKey && !altGraph;
  if (event.key.length === 1 && !control) return null;
  return { press: [playwrightKeys([...(control ? ["Control"] : []), ...(event.altKey && !altGraph ? ["Alt"] : []), ...shift], event.code)] };
}
