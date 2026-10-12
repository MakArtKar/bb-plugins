// Syntax highlighting for the Review diff: Shiki with the JavaScript regex
// engine (no WASM) and BB's active code theme (experimental_useCodeTheme).
// The plugin bundle is a single file, so only a fixed set of common grammars
// is included; other files render as plain text.
import { createHighlighterCore, type HighlighterCore, type ThemedToken } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import c from "@shikijs/langs/c";
import css from "@shikijs/langs/css";
import go from "@shikijs/langs/go";
import html from "@shikijs/langs/html";
import java from "@shikijs/langs/java";
import javascript from "@shikijs/langs/javascript";
import json from "@shikijs/langs/json";
import jsonc from "@shikijs/langs/jsonc";
import jsx from "@shikijs/langs/jsx";
import markdown from "@shikijs/langs/markdown";
import python from "@shikijs/langs/python";
import rust from "@shikijs/langs/rust";
import shellscript from "@shikijs/langs/shellscript";
import sql from "@shikijs/langs/sql";
import toml from "@shikijs/langs/toml";
import tsx from "@shikijs/langs/tsx";
import typescript from "@shikijs/langs/typescript";
import yaml from "@shikijs/langs/yaml";
import type { PluginCodeThemeData } from "@get-bb/plugin-sdk/app";

export type { ThemedToken } from "shiki/core";

const LANGS = [c, css, go, html, java, javascript, json, jsonc, jsx, markdown, python, rust, shellscript, sql, toml, tsx, typescript, yaml];

const BY_EXTENSION: Record<string, string> = {
  c: "c",
  h: "c",
  css: "css",
  go: "go",
  html: "html",
  htm: "html",
  java: "java",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "jsonc",
  jsx: "jsx",
  md: "markdown",
  py: "python",
  pyi: "python",
  rs: "rust",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  sql: "sql",
  toml: "toml",
  tsx: "tsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  yml: "yaml",
  yaml: "yaml",
};

/** Shiki language id for `path`, or null when no bundled grammar fits. */
export function languageOf(path: string): string | null {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot < 0 ? null : (BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null);
}

let highlighter: Promise<HighlighterCore> | null = null;

function getHighlighter(): Promise<HighlighterCore> {
  highlighter ??= createHighlighterCore({
    langs: LANGS,
    themes: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  return highlighter;
}

/** Tokens per line of `code`; null when the language or theme cannot be used. */
export async function tokenize(code: string, lang: string, theme: PluginCodeThemeData): Promise<ThemedToken[][] | null> {
  const instance = await getHighlighter();
  // BB theme ids are stable per document; a changed theme comes with a new name.
  const themeName = `bb:${theme.name}:${theme.type}`;
  if (!instance.getLoadedThemes().includes(themeName)) {
    await instance.loadTheme({
      name: themeName,
      type: theme.type,
      fg: theme.fg,
      bg: theme.bg,
      colors: { ...theme.colors },
      tokenColors: theme.tokenColors.map((rule) => ({ ...rule })) as never,
    });
  }
  try {
    return instance.codeToTokens(code, { lang, theme: themeName }).tokens;
  } catch {
    return null;
  }
}
