// Review parts of the Review panel: a line-based diff with line comments, and
// per-file approvals.
//
// BB's experimental_Diff has no line callbacks, so the Review panel renders
// patches itself, highlighted with Shiki in BB's code theme (highlight.ts),
// and every line can take a comment. A click on a line number starts a comment, Shift+click extends it
// to a range. The comment goes to the thread's composer (see comments.ts) and
// stays on the line as a note while the line keeps its number and text.
import { Fragment, useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { experimental_useCodeTheme as useCodeTheme } from "@get-bb/plugin-sdk/app";
import { HugeiconsIcon } from "@hugeicons/react";
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { sendReviewComment } from "./comments";
import { languageOf, tokenize, type ThemedToken } from "./highlight";
import { memory, readStored, readStoredRecord, writeStored } from "./storage";
import type { ChangedFile } from "../../contract";

interface CodeRow {
  kind: "context" | "add" | "del";
  text: string;
  oldNo: number | null;
  newNo: number | null;
}
type Row = CodeRow | { kind: "hunk"; text: string } | { kind: "meta"; text: string };

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Rows of a single-file unified patch; file headers before the first hunk are skipped. */
export function parsePatch(patch: string): Row[] {
  const rows: Row[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const lines = patch.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      inHunk = true;
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) continue;
    const marker = line[0];
    const text = line.slice(1);
    if (marker === "+") rows.push({ kind: "add", text, oldNo: null, newNo: newNo++ });
    else if (marker === "-") rows.push({ kind: "del", text, oldNo: oldNo++, newNo: null });
    else if (marker === "\\") rows.push({ kind: "meta", text: line });
    else rows.push({ kind: "context", text, oldNo: oldNo++, newNo: newNo++ });
  }
  return rows;
}

/** Larger diffs render as plain text: tokenizing them would stall the panel. */
const HIGHLIGHT_MAX_ROWS = 5000;
/** Side texts longer than this are not tokenized; their hunks are tokenized alone. */
const HIGHLIGHT_MAX_SIDE_LINES = 20_000;

type Sides = ChangedFile["sides"];

/**
 * Highlighted tokens per row index, from the old side (context and deleted
 * lines) and the new side (context and added lines). A side whose text came
 * with the diff is tokenized whole, so a hunk that starts inside a docstring
 * or block comment keeps its colors; otherwise each hunk is tokenized alone.
 */
function useRowTokens(rows: Row[], path: string, oldText: string | null, newText: string | null): Map<number, ThemedToken[]> | null {
  const { theme } = useCodeTheme();
  const lang = languageOf(path);
  const [tokens, setTokens] = useState<Map<number, ThemedToken[]> | null>(null);
  useEffect(() => {
    setTokens(null);
    if (!theme || !lang || rows.length > HIGHLIGHT_MAX_ROWS) return;
    let cancelled = false;
    (async () => {
      const result = new Map<number, ThemedToken[]>();
      const hunks: number[][] = [];
      rows.forEach((row, index) => {
        if (row.kind === "hunk") hunks.push([]);
        else if (row.kind !== "meta") hunks[hunks.length - 1]?.push(index);
      });
      for (const side of ["old", "new"] as const) {
        const lineOf = (index: number) => {
          const row = rows[index] as CodeRow;
          return side === "old" ? row.oldNo : row.newNo;
        };
        // Context lines take their new-side tokens.
        const takes = (index: number) => side === "new" || rows[index]!.kind === "del";
        const text = side === "old" ? oldText : newText;
        const lines = text?.split("\n");
        const sideRows = hunks.flat().filter((index) => lineOf(index) !== null);
        if (
          text != null &&
          lines &&
          lines.length <= HIGHLIGHT_MAX_SIDE_LINES &&
          sideRows.every((index) => lines[lineOf(index)! - 1] === (rows[index] as CodeRow).text)
        ) {
          const tokenized = await tokenize(text, lang, theme);
          if (!tokenized) return;
          for (const index of sideRows) if (takes(index)) result.set(index, tokenized[lineOf(index)! - 1] ?? []);
          continue;
        }
        for (const hunk of hunks) {
          const indexes = hunk.filter((index) => lineOf(index) !== null);
          if (indexes.length === 0) continue;
          const tokenized = await tokenize(indexes.map((index) => (rows[index] as CodeRow).text).join("\n"), lang, theme);
          if (!tokenized) return;
          indexes.forEach((index, line) => {
            if (takes(index)) result.set(index, tokenized[line] ?? []);
          });
        }
      }
      if (!cancelled) setTokens(result);
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [rows, lang, theme, oldText, newText]);
  return tokens;
}

function tokenStyle(token: ThemedToken) {
  const style = token.fontStyle ?? 0;
  return {
    color: token.color,
    fontStyle: style & 1 ? "italic" : undefined,
    fontWeight: style & 2 ? 600 : undefined,
    textDecoration: style & 4 ? "underline" : undefined,
  };
}

/** Short stable hash of a patch, so an approval resets when the file's diff changes. */
export function patchHash(patch: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < patch.length; index++) {
    hash ^= patch.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${patch.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

/**
 * Approved files of one diff (thread, repository, mode), as path → patch hash.
 * A file counts as approved only while its patch hash is unchanged.
 */
export function useApprovals(key: string) {
  const [approved, setApproved] = useState<Record<string, string>>(() => readStoredRecord<string>(key));
  const [loadedKey, setLoadedKey] = useState(key);
  if (loadedKey !== key) {
    setLoadedKey(key);
    setApproved(readStoredRecord<string>(key));
  }
  const set = useCallback(
    (path: string, hash: string | null) => {
      setApproved((current) => {
        const next = { ...current };
        if (hash === null) delete next[path];
        else next[path] = hash;
        writeStored(key, next, true);
        return next;
      });
    },
    [key],
  );
  return { approved, set };
}

export interface ReviewNote {
  id: string;
  /** "" for the workspace root, else a submodule path. */
  repo: string;
  path: string;
  /** The last commented line: its side, number, and text. */
  anchor: { side: "old" | "new"; line: number; text: string };
  /** Line label sent with the comment, e.g. "12-14" or "old 5". */
  lines: string;
  body: string;
  at: number;
}

/** Comments sent from the Review panel of a thread, kept as notes on their lines. */
export function useReviewNotes(threadId: string) {
  const key = `comments:${threadId}`;
  const [notes, setNotes] = useState<ReviewNote[]>(() => {
    const stored = readStored<unknown>(key, []);
    return Array.isArray(stored) ? (stored as ReviewNote[]) : [];
  });
  const update = useCallback(
    (change: (current: ReviewNote[]) => ReviewNote[]) => {
      setNotes((current) => {
        const next = change(current);
        writeStored(key, next, true);
        return next;
      });
    },
    [key],
  );
  const add = useCallback((note: ReviewNote) => update((current) => [...current, note]), [update]);
  const remove = useCallback((id: string) => update((current) => current.filter((note) => note.id !== id)), [update]);
  return { notes, add, remove };
}

function anchorOf(row: CodeRow): ReviewNote["anchor"] {
  return row.newNo !== null
    ? { side: "new", line: row.newNo, text: row.text }
    : { side: "old", line: row.oldNo ?? 0, text: row.text };
}

function anchorKey(side: "old" | "new", line: number): string {
  return `${side}:${line}`;
}

/** "12", "12-14", or "old 5-7" when the range has no new-side lines. */
function linesLabel(rows: CodeRow[]): string {
  const range = (numbers: number[]) => {
    const first = numbers[0];
    const last = numbers[numbers.length - 1];
    return first === last ? `${first}` : `${first}-${last}`;
  };
  const newNumbers = rows.flatMap((row) => (row.newNo === null ? [] : [row.newNo]));
  if (newNumbers.length > 0) return range(newNumbers);
  return `old ${range(rows.flatMap((row) => (row.oldNo === null ? [] : [row.oldNo])))}`;
}

const SNIPPET_MAX_LINES = 20;

/** The text that goes to the composer: location, the commented lines, the comment. */
export function formatComment(location: string, rows: CodeRow[], body: string): string {
  const marker = (row: CodeRow) => (row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ");
  const shown = rows.slice(0, SNIPPET_MAX_LINES).map((row) => `${marker(row)}${row.text}`);
  if (rows.length > SNIPPET_MAX_LINES) shown.push(`… ${rows.length - SNIPPET_MAX_LINES} more lines`);
  const snippet = shown.join("\n");
  const fence = snippet.includes("```") ? "````" : "```";
  return `Review comment on \`${location}\`:\n${fence}diff\n${snippet}\n${fence}\n${body.trim()}`;
}

const ROW_CLASS: Record<CodeRow["kind"], string> = {
  context: "",
  add: "bg-green-500/10",
  del: "bg-red-500/10",
};
const MARKER_CLASS: Record<CodeRow["kind"], string> = {
  context: "text-muted-foreground",
  add: "text-green-600 dark:text-green-400",
  del: "text-red-600 dark:text-red-400",
};

interface Selection {
  from: number;
  to: number;
}

function CommentForm({
  draftKey,
  label,
  onSubmit,
  onCancel,
}: {
  draftKey: string;
  label: string;
  onSubmit: (body: string) => void;
  onCancel: () => void;
}) {
  const [body, setBody] = useState(() => (memory.get(draftKey) as string | undefined) ?? "");
  const change = (value: string) => {
    setBody(value);
    memory.set(draftKey, value);
  };
  const submit = () => {
    if (!body.trim()) return;
    memory.delete(draftKey);
    onSubmit(body);
  };
  return (
    <div className="border-y border-border bg-muted/40 px-2 py-2 font-sans">
      <div className="mb-1 text-[11px] text-muted-foreground">Comment on line {label}</div>
      <textarea
        autoFocus
        value={body}
        onChange={(event) => change(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            submit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
        rows={3}
        placeholder="Comment for the agent…"
        className="w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <span className="mr-auto text-[11px] text-muted-foreground">⌘↵ to add to the thread</span>
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" className="h-7 px-2 text-xs" disabled={!body.trim()} onClick={submit}>
          Add to thread
        </Button>
      </div>
    </div>
  );
}

function NoteCard({ note, onRemove }: { note: ReviewNote; onRemove: () => void }) {
  return (
    <div className="flex items-start gap-2 border-y border-border bg-muted/40 px-2 py-1.5 font-sans">
      <div className="min-w-0 flex-1">
        <div className="text-[11px] text-muted-foreground">
          Line {note.lines} · sent to the thread
        </div>
        <div className="whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">{note.body}</div>
      </div>
      <button
        type="button"
        aria-label="Remove note"
        title="Remove this note (the message in the thread stays)"
        onClick={onRemove}
        className="shrink-0 rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <HugeiconsIcon icon={Cancel01Icon} size={12} />
      </button>
    </div>
  );
}

/**
 * The diff of one file with line comments. `location` is the file path as
 * the agent sees it (submodule files include the submodule path).
 */
export function ReviewDiff({
  threadId,
  repo,
  path,
  location,
  patch,
  sides,
  notes,
  onNoteAdded,
  onNoteRemoved,
  onSent,
}: {
  threadId: string;
  repo: string;
  path: string;
  location: string;
  patch: string;
  sides: Sides;
  notes: ReviewNote[];
  onNoteAdded: (note: ReviewNote) => void;
  onNoteRemoved: (id: string) => void;
  onSent: (where: "composer" | "queued") => void;
}) {
  const rows = useMemo(() => parsePatch(patch), [patch]);
  const tokens = useRowTokens(rows, path, sides?.old ?? null, sides?.new ?? null);
  const [selection, setSelection] = useState<Selection | null>(null);

  const notesByAnchor = useMemo(() => {
    const map = new Map<string, ReviewNote[]>();
    for (const note of notes) {
      if (note.repo !== repo || note.path !== path) continue;
      const key = anchorKey(note.anchor.side, note.anchor.line);
      map.set(key, [...(map.get(key) ?? []), note]);
    }
    return map;
  }, [notes, repo, path]);

  const select = (index: number, event: MouseEvent) => {
    const extend = event.shiftKey;
    setSelection((current) =>
      extend && current
        ? { from: Math.min(current.from, index), to: Math.max(current.to, index) }
        : { from: index, to: index },
    );
  };

  const selectedRows = selection
    ? rows.slice(selection.from, selection.to + 1).filter((row): row is CodeRow => row.kind !== "hunk" && row.kind !== "meta")
    : [];

  const submit = (body: string) => {
    if (selectedRows.length === 0) return;
    const lines = linesLabel(selectedRows);
    const where = sendReviewComment(threadId, formatComment(`${location}:${lines}`, selectedRows, body));
    onNoteAdded({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      repo,
      path,
      anchor: anchorOf(selectedRows[selectedRows.length - 1]!),
      lines,
      body: body.trim(),
      at: Date.now(),
    });
    setSelection(null);
    onSent(where);
  };

  return (
    <div className="font-mono text-xs leading-5" style={{ tabSize: 4 }}>
      {rows.map((row, index) => {
        if (row.kind === "hunk" || row.kind === "meta") {
          return (
            <div key={index} className="select-none bg-muted/50 px-2 text-muted-foreground [overflow-wrap:anywhere]">
              {row.text}
            </div>
          );
        }
        const selected = selection !== null && index >= selection.from && index <= selection.to;
        const anchor = anchorOf(row);
        const rowNotes = (notesByAnchor.get(anchorKey(anchor.side, anchor.line)) ?? []).filter(
          (note) => note.anchor.text === row.text,
        );
        return (
          <Fragment key={index}>
            <div className={cn("group flex", ROW_CLASS[row.kind], selected && "bg-blue-500/20")}>
              <button
                type="button"
                onClick={(event) => select(index, event)}
                title="Comment on this line (Shift+click: extend to a range)"
                className={cn(
                  "relative flex shrink-0 select-none text-right text-muted-foreground hover:text-foreground",
                  rowNotes.length > 0 && "text-blue-600 dark:text-blue-400",
                )}
              >
                <span className="w-9 pr-1">{row.oldNo ?? ""}</span>
                <span className="w-9 pr-1">{row.newNo ?? ""}</span>
                <span className="absolute left-0.5 top-0 hidden size-4 items-center justify-center rounded-sm bg-blue-600 font-sans text-[11px] leading-4 text-white group-hover:flex">
                  +
                </span>
              </button>
              <span className={cn("w-4 shrink-0 select-none text-center", MARKER_CLASS[row.kind])}>
                {row.kind === "add" ? "+" : row.kind === "del" ? "−" : ""}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap pr-2 [overflow-wrap:anywhere]">
                {tokens?.get(index)?.map((token, part) => (
                  <span key={part} style={tokenStyle(token)}>
                    {token.content}
                  </span>
                )) ?? row.text}
                {row.text ? "" : " "}
              </span>
            </div>
            {rowNotes.map((note) => (
              <NoteCard key={note.id} note={note} onRemove={() => onNoteRemoved(note.id)} />
            ))}
            {selection !== null && index === selection.to && selectedRows.length > 0 && (
              <CommentForm
                key={`${selection.from}:${selection.to}`}
                draftKey={`comment-draft:${threadId}:${repo}:${path}`}
                label={linesLabel(selectedRows)}
                onSubmit={submit}
                onCancel={() => setSelection(null)}
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
