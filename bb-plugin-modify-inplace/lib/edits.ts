// Pure text helpers shared by server.ts and the tests: applying the agent's
// find/replace edits to a message, the agent-only seed of an edit chat, and
// the note that tells the thread's own agent what the user changed.

export interface TextEdit {
  /** Text of the current message to replace; must occur exactly once. */
  find: string;
  replace: string;
}

export type ApplyResult = { ok: true; text: string } | { ok: false; error: string };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Start offsets of every occurrence of `needle` in `text`. */
function occurrences(text: string, needle: string): number[] {
  const found: number[] = [];
  for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + 1)) {
    found.push(index);
  }
  return found;
}

/**
 * Finds `find` in `text`: exactly first, then with any run of whitespace
 * matching any other run (the model often re-wraps lines or drops a trailing
 * space). Returns the matched range, or why there is none.
 */
export function locate(text: string, find: string): { start: number; end: number } | { error: string } {
  const exact = occurrences(text, find);
  if (exact.length === 1) return { start: exact[0], end: exact[0] + find.length };
  if (exact.length > 1) return { error: `occurs ${exact.length} times; include more surrounding text so it is unique` };

  const words = find.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { error: "is empty" };
  const pattern = new RegExp(words.map(escapeRegExp).join("\\s+"), "g");
  const loose = [...text.matchAll(pattern)];
  if (loose.length === 1) {
    const match = loose[0];
    return { start: match.index, end: match.index + match[0].length };
  }
  if (loose.length > 1) return { error: `occurs ${loose.length} times; include more surrounding text so it is unique` };
  return { error: "was not found; copy it exactly from the current text of the message" };
}

/** Applies `edits` one after another. Each edit sees the result of the ones before it. */
export function applyEdits(text: string, edits: readonly TextEdit[]): ApplyResult {
  let current = text;
  for (const [index, edit] of edits.entries()) {
    const range = locate(current, edit.find);
    if ("error" in range) {
      return { ok: false, error: `Edit ${index + 1}: the "find" text ${range.error}. No edit was applied.` };
    }
    current = current.slice(0, range.start) + edit.replace + current.slice(range.end);
  }
  if (current === text) return { ok: false, error: "The edits do not change the message. No edit was applied." };
  return { ok: true, text: current };
}

/** Paragraphs (blocks separated by blank lines), the unit of the change note. */
export function blocks(text: string): string[] {
  return text
    .split(/\n[ \t]*\n/)
    .map((block) => block.trim())
    .filter(Boolean);
}

export interface BlockChange {
  before: string;
  after: string;
}

/**
 * The paragraphs that differ between `before` and `after`, grouped into runs:
 * an LCS over paragraphs, so a change in one paragraph does not report the
 * whole message.
 */
export function changedBlocks(before: string, after: string): BlockChange[] {
  const a = blocks(before);
  const b = blocks(after);
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const changes: BlockChange[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    if (removed.length > 0 || added.length > 0) {
      changes.push({ before: removed.join("\n\n"), after: added.join("\n\n") });
    }
    removed = [];
    added = [];
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      added.push(b[j]);
      j += 1;
    } else {
      removed.push(a[i]);
      i += 1;
    }
  }
  flush();
  return changes;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Wraps untrusted text in a tag the model can tell apart from instructions. */
function fenced(tag: string, text: string): string {
  return `<${tag}>\n${text.replaceAll(`</${tag}>`, `<\\/${tag}>`)}\n</${tag}>`;
}

/** The agent-only context the edit chat's fork starts with. */
export function buildSeed(input: {
  current: string;
  selection: string;
  edited: boolean;
  /** The plain-language rewrite (clean-answers) the user selected in, if any. */
  rewrite?: string | null;
}): string {
  const rewrite = input.rewrite
    ? [
        "The user reads this reply through the clean-answers plugin, which shows a plain-language rewrite of it instead of the reply. The selected fragment is from that rewrite, so find the part of the reply it retells and change the reply; the rewrite is made again from the changed reply. The rewrite as shown:",
        fenced("rewrite", input.rewrite),
        "",
      ]
    : [];
  return [
    "[Modify inplace] The user selected a fragment of one of your earlier replies in this thread and wants that reply changed in place. Do not write a new answer to the conversation. Change the reply itself with the `modify_message_in_place` tool.",
    "",
    input.edited
      ? "Current text of the reply (Markdown). It already contains earlier in-place edits, so it can differ from what you remember writing:"
      : "Current text of the reply (Markdown):",
    fenced("reply", input.current),
    "",
    "The fragment the user selected, as rendered on screen (Markdown syntax is stripped):",
    fenced("selection", input.selection),
    "",
    ...rewrite,
    "The user's next message says what to change. Rules:",
    "- Change only what the user asks for. Keep every other part of the reply exactly as it is: wording, formatting, language, and structure.",
    "- If the change makes another part of the reply wrong or inconsistent, fix that part too, and only that part.",
    "- If the user does not understand the fragment, rewrite the fragment so it becomes clear (plain words, a short example), still in place.",
    "- Each edit's `find` must be an exact, unique piece of the current reply text above. Keep edits small: replace the sentence or paragraph that changes, not the whole reply.",
    "- Do not change files, run commands that change anything, or continue other work from the thread. You may read files or run read-only commands to check a fact.",
    "- After the tool succeeds, answer in one or two short sentences: what you changed. If the user asks a question, answer it briefly and still apply the change it implies.",
    "- The user can ask for more changes in this chat. The tool result shows the new text of the reply; later edits apply to that text.",
  ].join("\n");
}

export interface MessageChange {
  /** The text the thread's agent last knew. */
  before: string;
  /** The text the user sees now. */
  after: string;
}

const NOTE_LIMIT = 12_000;

/** Agent-only note for the thread's own agent, sent with the user's next message. */
export function buildAgentNote(changes: readonly MessageChange[]): string {
  const relevant = changes.filter((change) => change.before !== change.after);
  if (relevant.length === 0) {
    return "[Modify inplace] No in-place edits of your replies are pending.";
  }
  const parts = [
    "[Modify inplace] The user edited some of your earlier replies in this thread in place. They now read the edited text instead of what you wrote. Treat the edited version as what you said, and take the corrections into account.",
  ];
  for (const change of relevant) {
    const start = clip(change.before.replace(/\s+/g, " ").trim(), 100);
    parts.push("", `Reply that began "${start}":`);
    for (const block of changedBlocks(change.before, change.after)) {
      parts.push(fenced("before", block.before || "(nothing)"), fenced("after", block.after || "(removed)"));
    }
  }
  return clip(parts.join("\n"), NOTE_LIMIT);
}

/**
 * Timeline row ids of assistant messages look like
 * `<threadId>:assistant:kind:assistant|turn:…|item:…`. The DOM id of a row
 * nested in a work summary has a prefix before that part, so the key is the
 * id from `<threadId>:assistant:` on. Returns null for other rows.
 */
export function assistantRowKey(rowId: string): { threadId: string; rowId: string } | null {
  const match = /(thr_[A-Za-z0-9]+):assistant:/.exec(rowId);
  if (!match) return null;
  return { threadId: match[1], rowId: rowId.slice(match.index) };
}
