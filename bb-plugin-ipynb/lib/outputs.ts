// Chooses how to show one display output from its MIME bundle, in the same
// spirit as JupyterLab: the richest representation the viewer can render.
import { normalizeMath } from "./math";
import type { MimeBundle } from "./notebook";

export type DisplayChoice =
  | { kind: "image"; mime: string; src: string }
  | { kind: "html"; html: string; hasScripts: boolean }
  | { kind: "markdown"; markdown: string }
  | { kind: "json"; text: string }
  | { kind: "text"; text: string }
  | { kind: "unsupported"; mimes: readonly string[] };

const BASE64_IMAGES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function text(bundle: MimeBundle, mime: string): string | null {
  const value = bundle[mime];
  return typeof value === "string" ? value : null;
}

/** Turns a text/latex output into Markdown math BB can typeset. */
export function latexToMarkdown(latex: string): string {
  const trimmed = latex.trim();
  // SymPy and IPython.display.Math wrap the whole output in one `$…$`.
  const whole = /^\$(?!\$)([\s\S]*[^\s$])\$$/.exec(trimmed);
  if (whole !== null && !whole[1].includes("$")) return `$$\n${whole[1]}\n$$`;
  if (/^(\$|\\\(|\\\[|\\begin\{)/.test(trimmed)) return normalizeMath(trimmed);
  return `$$\n${trimmed}\n$$`;
}

function chooseImage(bundle: MimeBundle): DisplayChoice | null {
  const svg = text(bundle, "image/svg+xml");
  if (svg !== null) {
    // An <img> never runs scripts embedded in the SVG.
    return {
      kind: "image",
      mime: "image/svg+xml",
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    };
  }
  for (const mime of BASE64_IMAGES) {
    const data = text(bundle, mime);
    if (data !== null) {
      return {
        kind: "image",
        mime,
        src: `data:${mime};base64,${data.replace(/\s+/g, "")}`,
      };
    }
  }
  return null;
}

/** Picks a representation in JupyterLab's order: HTML, Markdown, LaTeX, images. */
export function chooseDisplay(bundle: MimeBundle): DisplayChoice {
  const image = chooseImage(bundle);
  const html = text(bundle, "text/html");
  if (html !== null) {
    const hasScripts = /<script[\s>]/i.test(html);
    // Script-driven HTML (Plotly, Bokeh) stays blank without its scripts, so
    // a static image of the same output is the better choice.
    if (!(hasScripts && image !== null)) return { kind: "html", html, hasScripts };
  }
  const markdown = text(bundle, "text/markdown");
  if (markdown !== null) return { kind: "markdown", markdown: normalizeMath(markdown) };
  const latex = text(bundle, "text/latex");
  if (latex !== null) return { kind: "markdown", markdown: latexToMarkdown(latex) };
  if (image !== null) return image;
  if ("application/json" in bundle) {
    return {
      kind: "json",
      text: JSON.stringify(bundle["application/json"], null, 2) ?? "",
    };
  }
  const plain = text(bundle, "text/plain");
  if (plain !== null) return { kind: "text", text: plain };
  return { kind: "unsupported", mimes: Object.keys(bundle) };
}

export type MarkdownPart =
  | { kind: "markdown"; text: string }
  | { kind: "image"; src: string; alt: string };

const ATTACHMENT_IMAGE =
  /!\[([^\]]*)\]\(<?attachment:([^)\s>]+)>?(?:\s+"[^"]*")?\)|<img\b[^>]*\bsrc=["']attachment:([^"']+)["'][^>]*>/gi;

function decodeName(name: string): string {
  try {
    return decodeURI(name);
  } catch {
    return name;
  }
}

/**
 * Splits a markdown cell around its pasted images (`![x](attachment:a.png)`).
 * BB's Markdown drops `data:` URLs, so the viewer draws those images itself
 * between the Markdown parts. Code fences are left untouched.
 */
export function splitAttachments(
  source: string,
  attachments: Readonly<Record<string, MimeBundle>>,
): MarkdownPart[] {
  if (Object.keys(attachments).length === 0) return [{ kind: "markdown", text: source }];
  const parts: MarkdownPart[] = [];
  let pending: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (pending.some((line) => line.trim() !== "")) {
      parts.push({ kind: "markdown", text: pending.join("\n") });
    }
    pending = [];
  };
  for (const line of source.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    }
    if (fence !== null || marker !== undefined) {
      pending.push(line);
      continue;
    }
    let rest = 0;
    for (const match of line.matchAll(ATTACHMENT_IMAGE)) {
      const name = match[2] ?? match[3];
      const bundle = attachments[name] ?? attachments[decodeName(name)];
      const image = bundle === undefined ? null : chooseImage(bundle);
      if (image === null || image.kind !== "image") continue;
      const before = line.slice(rest, match.index);
      if (before.trim() !== "") pending.push(before);
      flush();
      parts.push({ kind: "image", src: image.src, alt: match[1] ?? decodeName(name) });
      rest = match.index + match[0].length;
    }
    const after = line.slice(rest);
    if (rest === 0 || after.trim() !== "") pending.push(after);
  }
  flush();
  return parts;
}
