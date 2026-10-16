// Finds inline `$...$` math in plain text.
//
// bb's chat markdown runs remark-math with singleDollarTextMath off, so only
// `$$...$$` becomes math and `$...$` reaches the DOM as text. The rules follow
// pandoc's tex_math_dollars so prices and shell variables stay text:
// - the opening `$` is not followed by whitespace,
// - the closing `$` is not preceded by whitespace and not followed by a digit,
// - neither delimiter is part of `$$`, and a `$` after a backslash is literal,
// - the TeX has a letter, digit or backslash, so `$...$` itself stays text.

export type TextPart =
  | { kind: "text"; value: string }
  | { kind: "math"; tex: string; source: string };

const MAX_TEX_LENGTH = 2000;

function isSpace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

/** Index of the closing `$` for an opening `$` at `open`, or -1. */
function findClose(text: string, open: number): number {
  for (let i = open + 1; i < text.length && i - open <= MAX_TEX_LENGTH; i++) {
    const char = text[i];
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "\n" && text[i + 1] === "\n") return -1;
    if (char !== "$") continue;
    if (text[i + 1] === "$") return -1;
    if (isSpace(text[i - 1]) || isDigit(text[i + 1])) continue;
    return i;
  }
  return -1;
}

/** Splits `text` into text and math parts; returns null when there is no math. */
export function splitMath(text: string): TextPart[] | null {
  if (!text.includes("$")) return null;
  const parts: TextPart[] = [];
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char !== "$") {
      i++;
      continue;
    }
    if (text[i + 1] === "$") {
      // `$$` belongs to bb's own math syntax; skip the whole run.
      while (text[i] === "$") i++;
      continue;
    }
    const next = text[i + 1];
    if (next === undefined || isSpace(next)) {
      i++;
      continue;
    }
    const close = findClose(text, i);
    if (close === -1) {
      i++;
      continue;
    }
    const tex = text.slice(i + 1, close);
    if (!/[\p{L}\p{N}\\]/u.test(tex)) {
      i = close;
      continue;
    }
    if (i > last) parts.push({ kind: "text", value: text.slice(last, i) });
    parts.push({
      kind: "math",
      tex,
      source: text.slice(i, close + 1),
    });
    last = close + 1;
    i = close + 1;
  }
  if (parts.length === 0) return null;
  if (last < text.length) parts.push({ kind: "text", value: text.slice(last) });
  return parts;
}
