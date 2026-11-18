// The rewriter's instructions live in the clean-answers skill of the user's
// ~/.agents repository; its body (without the YAML frontmatter) is the system
// prompt. The rules are part of the cache key, so editing the skill rewrites
// every message again.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_SKILL_PATH = "~/.agents/skills/clean-answers/SKILL.md";

/** Expands a leading `~/` to the home directory of the bb server user. */
export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

/** The Markdown after a leading `---` YAML frontmatter block. */
export function stripFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

/** Reads the rules from the skill file at `path` (already expanded). */
export async function loadRules(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? `rules not found: ${path}` : `cannot read the rules at ${path}: ${String(cause)}`);
  }
  const rules = stripFrontmatter(text).trim();
  if (!rules) throw new Error(`the rules file is empty: ${path}`);
  return rules;
}

/** Caps the question so a pasted log does not dominate the rewrite. */
const MAX_QUESTION_CHARS = 2_000;

export function buildPrompt(answer: string, question: string | null, extra: string): string {
  const parts: string[] = [];
  if (extra.trim()) parts.push(`Additional instructions from the user:\n${extra.trim()}`);
  if (question?.trim()) {
    const trimmed =
      question.length > MAX_QUESTION_CHARS ? `${question.slice(0, MAX_QUESTION_CHARS)}…` : question;
    parts.push(`The user's message that this answer replies to:\n<question>\n${trimmed}\n</question>`);
  }
  parts.push(`The answer to rewrite:\n<answer>\n${answer}\n</answer>`);
  return parts.join("\n\n");
}
