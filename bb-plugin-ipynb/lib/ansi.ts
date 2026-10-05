// Splits terminal text (IPython tracebacks, colored logs) into styled
// segments. Only SGR color and weight codes are kept; cursor and erase
// sequences are dropped.

export type AnsiColor =
  | { kind: "palette"; index: number }
  | { kind: "rgb"; r: number; g: number; b: number };

export interface AnsiStyle {
  fg: AnsiColor | null;
  bg: AnsiColor | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

export interface AnsiSegment {
  text: string;
  style: AnsiStyle;
}

const PLAIN: AnsiStyle = {
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
};

// CSI sequences, then OSC sequences (terminated by BEL or ST), then any
// other lone escape.
const ESCAPE = /\x1b\[([0-9;:]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function clampByte(value: number | undefined): number {
  return Math.min(Math.max(value ?? 0, 0), 255);
}

/** Reads a 38/48 extended color starting at `codes[i]`; returns codes used. */
function extendedColor(
  codes: readonly number[],
  i: number,
): { color: AnsiColor | null; used: number } {
  if (codes[i + 1] === 5) {
    return { color: { kind: "palette", index: clampByte(codes[i + 2]) }, used: 3 };
  }
  if (codes[i + 1] === 2) {
    return {
      color: {
        kind: "rgb",
        r: clampByte(codes[i + 2]),
        g: clampByte(codes[i + 3]),
        b: clampByte(codes[i + 4]),
      },
      used: 5,
    };
  }
  return { color: null, used: 1 };
}

function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  const codes = params === "" ? [0] : params.split(/[;:]/).map((part) => Number(part) || 0);
  let next = { ...style };
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (code === 0) next = { ...PLAIN };
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) next = { ...next, bold: false, dim: false };
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code >= 30 && code <= 37) next.fg = { kind: "palette", index: code - 30 };
    else if (code === 39) next.fg = null;
    else if (code >= 40 && code <= 47) next.bg = { kind: "palette", index: code - 40 };
    else if (code === 49) next.bg = null;
    else if (code >= 90 && code <= 97) next.fg = { kind: "palette", index: code - 90 + 8 };
    else if (code >= 100 && code <= 107) next.bg = { kind: "palette", index: code - 100 + 8 };
    else if (code === 38 || code === 48) {
      const { color, used } = extendedColor(codes, i);
      if (code === 38) next.fg = color;
      else next.bg = color;
      i += used - 1;
    }
  }
  return next;
}

export function parseAnsi(input: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let style = PLAIN;
  let last = 0;
  const push = (text: string) => {
    if (text === "") return;
    const previous = segments.at(-1);
    if (previous !== undefined && previous.style === style) previous.text += text;
    else segments.push({ text, style });
  };
  for (const match of input.matchAll(ESCAPE)) {
    push(input.slice(last, match.index));
    last = match.index + match[0].length;
    if (match[2] === "m") style = applySgr(style, match[1] ?? "");
  }
  push(input.slice(last));
  return segments;
}

/** Removes every escape sequence, e.g. for copying or plain display. */
export function stripAnsi(input: string): string {
  return input.replace(ESCAPE, "");
}

const DEFAULT_PALETTE = [
  // JupyterLab's terminal colors: readable on light and dark backgrounds.
  "#3e424d", "#e75c58", "#00a250", "#ddb62b", "#208ffb", "#d160c4", "#60c6c8", "#c5c1b4",
  "#282c36", "#b22b31", "#007427", "#b27d12", "#0065ca", "#a03196", "#258f8f", "#a1a6b2",
];

const THEME_KEYS = ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"];

/** The 16 base colors, preferring the active code theme's terminal colors. */
export function basePalette(themeColors: Readonly<Record<string, string>> | null): string[] {
  return DEFAULT_PALETTE.map((fallback, index) => {
    const name = THEME_KEYS[index % 8];
    const key = index < 8 ? `terminal.ansi${name}` : `terminal.ansiBright${name}`;
    return themeColors?.[key] ?? fallback;
  });
}

export function cssColor(color: AnsiColor, palette: readonly string[]): string {
  if (color.kind === "rgb") return `rgb(${color.r} ${color.g} ${color.b})`;
  const { index } = color;
  if (index < 16) return palette[index] ?? DEFAULT_PALETTE[index];
  if (index < 232) {
    // 6×6×6 color cube.
    const cube = index - 16;
    const level = (value: number) => (value === 0 ? 0 : 55 + value * 40);
    return `rgb(${level(Math.floor(cube / 36))} ${level(Math.floor(cube / 6) % 6)} ${level(cube % 6)})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray} ${gray} ${gray})`;
}
