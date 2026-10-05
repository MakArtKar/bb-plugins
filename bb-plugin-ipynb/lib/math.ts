// BB's Markdown renderer typesets only `$$` math, while Jupyter notebooks use
// MathJax delimiters: `$…$`, `\(…\)`, `\[…\]`, multi-line `$$` blocks and
// bare `\begin{align}` environments. These rewrites turn each of them into
// the `$$` form BB understands, leaving fenced and inline code untouched.

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Index of the `\`-escaped closer (`\)` or `\]`) at or after `from`, or -1. */
function findEscapedCloser(text: string, from: number, closer: string): number {
  for (let j = from; j < text.length - 1; j += 1) {
    if (text[j] !== "\\") continue;
    if (text[j + 1] === closer) return j;
    j += 1;
  }
  return -1;
}

/**
 * Closing `$` for a single-dollar span opened just before `start`, using
 * Pandoc's rules so prices like "$5 and $10" stay plain text: the content
 * must not start or end with whitespace and the closer must not be followed
 * by a digit.
 */
function findClosingDollar(text: string, start: number): number {
  if (start >= text.length || /\s/.test(text[start])) return -1;
  for (let j = start; j < text.length; j += 1) {
    if (text[j] === "\\") {
      j += 1;
      continue;
    }
    if (text[j] !== "$") continue;
    if (text[j + 1] === "$" || /\s/.test(text[j - 1]) || /\d/.test(text[j + 1] ?? "")) {
      return -1;
    }
    return j;
  }
  return -1;
}

/** Rewrites inline math in plain (non-code) text. */
function convertInlineText(text: string): string {
  let result = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === "\\") {
      const next = text[i + 1];
      if (next === "(" || next === "[") {
        const close = findEscapedCloser(text, i + 2, next === "(" ? ")" : "]");
        if (close !== -1) {
          result += `$$${text.slice(i + 2, close)}$$`;
          i = close + 2;
          continue;
        }
      }
      result += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (char === "$") {
      if (text[i + 1] === "$") {
        const close = text.indexOf("$$", i + 2);
        const end = close === -1 ? text.length : close + 2;
        result += text.slice(i, end);
        i = end;
        continue;
      }
      const close = findClosingDollar(text, i + 1);
      if (close !== -1) {
        result += `$$${text.slice(i + 1, close)}$$`;
        i = close + 1;
        continue;
      }
    }
    result += char;
    i += 1;
  }
  return result;
}

/** Rewrites inline math in one line, skipping inline code spans. */
function convertInlineLine(line: string): string {
  let result = "";
  let plainStart = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (line[runEnd] === "`") runEnd += 1;
    const fence = line.slice(i, runEnd);
    // A code span closes on a backtick run of exactly the same length.
    const closer = new RegExp(`(?<!\`)${fence}(?!\`)`, "g");
    closer.lastIndex = runEnd;
    const match = closer.exec(line);
    if (match === null) {
      i = runEnd;
      continue;
    }
    result += convertInlineText(line.slice(plainStart, i));
    result += line.slice(i, match.index + fence.length);
    i = match.index + fence.length;
    plainStart = i;
  }
  return result + convertInlineText(line.slice(plainStart));
}

// Jupyter's MathJax does not number equations; KaTeX's starred forms match.
const NUMBERED_ENVIRONMENTS = /\\(begin|end)\{(equation|align|gather|alignat)\}/g;

function unnumbered(line: string): string {
  return line.replace(NUMBERED_ENVIRONMENTS, "\\$1{$2*}");
}

type Block =
  | { kind: "text" }
  | { kind: "fence"; marker: string }
  | { kind: "math"; closer: "$$" | "\\]" }
  | { kind: "environment"; name: string };

/** Converts Jupyter-style math in a markdown cell to BB's `$$` syntax. */
export function normalizeMath(markdown: string): string {
  const out: string[] = [];
  let block: Block = { kind: "text" };

  for (const line of markdown.split("\n")) {
    const trimmed = line.trim();
    switch (block.kind) {
      case "fence": {
        out.push(line);
        const fence = FENCE.exec(line);
        if (
          fence !== null &&
          fence[1][0] === block.marker[0] &&
          fence[1].length >= block.marker.length &&
          line.trim() === fence[1]
        ) {
          block = { kind: "text" };
        }
        continue;
      }
      case "math": {
        const close = line.indexOf(block.closer);
        if (close === -1) {
          out.push(unnumbered(line));
          continue;
        }
        const before = unnumbered(line.slice(0, close));
        const after = line.slice(close + block.closer.length);
        if (before.trim() !== "") out.push(before);
        out.push("$$");
        if (after.trim() !== "") out.push(convertInlineLine(after));
        block = { kind: "text" };
        continue;
      }
      case "environment": {
        out.push(unnumbered(line));
        if (line.includes(`\\end{${block.name}}`)) {
          out.push("$$");
          block = { kind: "text" };
        }
        continue;
      }
      case "text":
        break;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      block = { kind: "fence", marker: fence[1] };
      out.push(line);
      continue;
    }

    // `$$…$$` or `\[…\]` alone on a line: display math, as Jupyter shows it.
    const single = /^\$\$([\s\S]+?)\$\$$/.exec(trimmed) ?? /^\\\[([\s\S]+?)\\\]$/.exec(trimmed);
    if (single !== null && !single[1].includes("$$")) {
      out.push("$$", unnumbered(single[1].trim()), "$$");
      continue;
    }

    // Opening of a multi-line display block, possibly with math on the
    // same line (`$$ a = b \\`).
    const opener = trimmed.startsWith("$$") ? "$$" : trimmed.startsWith("\\[") ? "\\[" : null;
    if (opener !== null) {
      const closer = opener === "$$" ? "$$" : "\\]";
      const rest = trimmed.slice(opener.length);
      if (!rest.includes(closer)) {
        out.push("$$");
        if (rest.trim() !== "") out.push(unnumbered(rest.trim()));
        block = { kind: "math", closer };
        continue;
      }
    }

    const environment = /^\\begin\{([A-Za-z*]+)\}/.exec(trimmed);
    if (environment !== null) {
      out.push("$$", unnumbered(line));
      if (line.includes(`\\end{${environment[1]}}`)) out.push("$$");
      else block = { kind: "environment", name: environment[1] };
      continue;
    }

    out.push(convertInlineLine(line));
  }

  // Close a block left open at the end of the cell so the rest of the
  // notebook is not swallowed into it.
  if (block.kind === "math" || block.kind === "environment") out.push("$$");
  return out.join("\n");
}
