import { readWidgetModels, type WidgetModels } from "./widgets";

// Parses Jupyter notebook JSON into the normalized cells the viewer renders.
// Accepts nbformat 4 and upgrades nbformat 3 (worksheets, heading cells,
// short MIME keys) on the way in. Everything here is untrusted file content,
// so every field is checked before use.

export type JsonObject = Readonly<Record<string, unknown>>;

/** A display output's MIME bundle: text types joined, JSON types kept as-is. */
export type MimeBundle = Readonly<Record<string, unknown>>;

export type NotebookOutput =
  | { kind: "stream"; name: "stdout" | "stderr"; text: string }
  | {
      kind: "display";
      /** Set for `execute_result`, null for `display_data`. */
      executionCount: number | null;
      data: MimeBundle;
      metadata: JsonObject;
    }
  | { kind: "error"; ename: string; evalue: string; traceback: string };

export type NotebookCell =
  | {
      kind: "markdown";
      id: string;
      source: string;
      attachments: Readonly<Record<string, MimeBundle>>;
    }
  | {
      kind: "code";
      id: string;
      source: string;
      executionCount: number | null;
      outputs: readonly NotebookOutput[];
    }
  | { kind: "raw"; id: string; source: string };

export interface Notebook {
  nbformat: number;
  /** Kernel language, e.g. "python". */
  language: string;
  /** Extension used to pick code highlighting, e.g. ".py". */
  fileExtension: string;
  /** Kernel display name, e.g. "Python 3 (ipykernel)". */
  kernelName: string | null;
  cells: readonly NotebookCell[];
  /** Saved ipywidgets state, keyed by model id. */
  widgetModels: WidgetModels;
}

export class NotebookParseError extends Error {}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function asCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** nbformat stores long text as a string or as a list of lines. */
export function joinMultiline(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.filter((part) => typeof part === "string").join("");
  }
  return "";
}

/**
 * Applies carriage returns the way a terminal does, so progress bars (tqdm)
 * show their final state instead of every intermediate frame.
 */
export function applyCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      let shown = "";
      for (const segment of line.split("\r")) {
        shown = segment + shown.slice(segment.length);
      }
      return shown;
    })
    .join("\n");
}

function normalizeBundle(data: unknown): MimeBundle {
  const bundle: Record<string, unknown> = {};
  for (const [mime, value] of Object.entries(asObject(data))) {
    bundle[mime] =
      typeof value === "string" || Array.isArray(value)
        ? joinMultiline(value)
        : value;
  }
  return bundle;
}

function parseOutput(raw: unknown): NotebookOutput | null {
  const output = asObject(raw);
  switch (output.output_type) {
    case "stream":
      return {
        kind: "stream",
        name: output.name === "stderr" ? "stderr" : "stdout",
        text: joinMultiline(output.text),
      };
    case "execute_result":
    case "display_data":
      return {
        kind: "display",
        executionCount:
          output.output_type === "execute_result"
            ? asCount(output.execution_count)
            : null,
        data: normalizeBundle(output.data),
        metadata: asObject(output.metadata),
      };
    case "error": {
      const ename = typeof output.ename === "string" ? output.ename : "Error";
      const evalue = typeof output.evalue === "string" ? output.evalue : "";
      const traceback = Array.isArray(output.traceback)
        ? output.traceback.filter((line) => typeof line === "string").join("\n")
        : "";
      return {
        kind: "error",
        ename,
        evalue,
        traceback: traceback || `${ename}: ${evalue}`,
      };
    }
    default:
      return null;
  }
}

/** Jupyter shows consecutive writes to the same stream as one block. */
function mergeStreams(outputs: NotebookOutput[]): NotebookOutput[] {
  const merged: NotebookOutput[] = [];
  for (const output of outputs) {
    const previous = merged.at(-1);
    if (
      output.kind === "stream" &&
      previous?.kind === "stream" &&
      previous.name === output.name
    ) {
      merged[merged.length - 1] = {
        ...previous,
        text: previous.text + output.text,
      };
    } else {
      merged.push(output);
    }
  }
  return merged.map((output) =>
    output.kind === "stream"
      ? { ...output, text: applyCarriageReturns(output.text) }
      : output,
  );
}

function parseCell(raw: unknown, index: number): NotebookCell | null {
  const cell = asObject(raw);
  const id = asString(cell.id) ?? `cell-${index}`;
  const source = joinMultiline(cell.source);
  switch (cell.cell_type) {
    case "markdown": {
      const attachments: Record<string, MimeBundle> = {};
      for (const [name, bundle] of Object.entries(asObject(cell.attachments))) {
        attachments[name] = normalizeBundle(bundle);
      }
      return { kind: "markdown", id, source, attachments };
    }
    case "code":
      return {
        kind: "code",
        id,
        source,
        executionCount: asCount(cell.execution_count),
        outputs: mergeStreams(
          (Array.isArray(cell.outputs) ? cell.outputs : [])
            .map(parseOutput)
            .filter((output): output is NotebookOutput => output !== null),
        ),
      };
    case "raw":
      return { kind: "raw", id, source };
    default:
      return null;
  }
}

// nbformat 3 → 4 -----------------------------------------------------------

const V3_MIME_KEYS: Readonly<Record<string, string>> = {
  text: "text/plain",
  html: "text/html",
  svg: "image/svg+xml",
  png: "image/png",
  jpeg: "image/jpeg",
  latex: "text/latex",
  json: "application/json",
  javascript: "application/javascript",
  markdown: "text/markdown",
};

function upgradeV3Output(raw: unknown): unknown {
  const output = asObject(raw);
  const type = output.output_type;
  if (type === "stream") {
    return { output_type: "stream", name: output.stream, text: output.text };
  }
  if (type === "pyerr") return { ...output, output_type: "error" };
  if (type !== "pyout" && type !== "display_data") return output;
  const data: Record<string, unknown> = {};
  for (const [key, mime] of Object.entries(V3_MIME_KEYS)) {
    if (key in output) data[mime] = output[key];
  }
  return {
    output_type: type === "pyout" ? "execute_result" : "display_data",
    execution_count: output.prompt_number,
    data,
    metadata: output.metadata,
  };
}

function upgradeV3Cell(raw: unknown): unknown {
  const cell = asObject(raw);
  if (cell.cell_type === "heading") {
    const level = Math.min(Math.max(asCount(cell.level) ?? 1, 1), 6);
    return {
      cell_type: "markdown",
      source: `${"#".repeat(level)} ${joinMultiline(cell.source)}`,
    };
  }
  if (cell.cell_type !== "code") return cell;
  return {
    cell_type: "code",
    source: cell.input,
    execution_count: cell.prompt_number,
    outputs: Array.isArray(cell.outputs) ? cell.outputs.map(upgradeV3Output) : [],
  };
}

// Language ----------------------------------------------------------------

const LANGUAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  python: ".py",
  python3: ".py",
  r: ".r",
  julia: ".jl",
  javascript: ".js",
  typescript: ".ts",
  scala: ".scala",
  sql: ".sql",
  bash: ".sh",
  sh: ".sh",
  "c++": ".cpp",
  cpp: ".cpp",
  c: ".c",
  rust: ".rs",
  go: ".go",
  java: ".java",
  kotlin: ".kt",
  ruby: ".rb",
  haskell: ".hs",
  matlab: ".m",
  octave: ".m",
  "c#": ".cs",
  csharp: ".cs",
  "f#": ".fs",
  fsharp: ".fs",
  powershell: ".ps1",
  lua: ".lua",
};

/** Cell magics that switch the cell body to another language. */
const CELL_MAGIC_EXTENSIONS: Readonly<Record<string, string>> = {
  bash: ".sh",
  sh: ".sh",
  script: ".sh",
  html: ".html",
  javascript: ".js",
  js: ".js",
  latex: ".tex",
  markdown: ".md",
  sql: ".sql",
  ruby: ".rb",
  perl: ".pl",
  python: ".py",
  python3: ".py",
  svg: ".svg",
};

/**
 * File name that makes BB's highlighter pick the right grammar for a code
 * cell: `%%bash` cells highlight as shell, `%%writefile x.yaml` as YAML.
 */
export function codeCellFileName(source: string, notebookExtension: string): string {
  const magic = /^%%(\w+)[ \t]*([^\n]*)/.exec(source);
  if (magic !== null) {
    const [, name, argument] = magic;
    if (name === "writefile") {
      const target = argument.split(/\s+/).filter((part) => !part.startsWith("-")).at(-1);
      const extension = target ? /\.[\w+-]+$/.exec(target)?.[0] : undefined;
      if (extension) return `cell${extension}`;
    }
    const extension = CELL_MAGIC_EXTENSIONS[name];
    if (extension) return `cell${extension}`;
  }
  return `cell${notebookExtension}`;
}

/** Short FNV-1a hash, used to give each cell revision its own cache key. */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

// Entry point -------------------------------------------------------------

export function parseNotebook(text: string): Notebook {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new NotebookParseError(`The file is not valid JSON: ${reason}`);
  }
  if (!isObject(json)) {
    throw new NotebookParseError("The file is not a Jupyter notebook.");
  }
  const nbformat = asCount(json.nbformat) ?? 4;
  const metadata = asObject(json.metadata);
  let rawCells: unknown[];
  if (Array.isArray(json.cells)) {
    rawCells = json.cells;
  } else if (Array.isArray(json.worksheets)) {
    rawCells = json.worksheets
      .flatMap((sheet) => {
        const cells = asObject(sheet).cells;
        return Array.isArray(cells) ? cells : [];
      })
      .map(upgradeV3Cell);
  } else {
    throw new NotebookParseError("The file has no notebook cells.");
  }

  const languageInfo = asObject(metadata.language_info);
  const kernelspec = asObject(metadata.kernelspec);
  const language = (
    asString(languageInfo.name) ??
    asString(kernelspec.language) ??
    asString(metadata.language) ??
    "python"
  ).toLowerCase();
  const declaredExtension = asString(languageInfo.file_extension);

  return {
    nbformat,
    language,
    fileExtension:
      declaredExtension !== null && /^\.[\w+-]+$/.test(declaredExtension)
        ? declaredExtension
        : (LANGUAGE_EXTENSIONS[language] ?? ".txt"),
    kernelName: asString(kernelspec.display_name),
    widgetModels: readWidgetModels(metadata),
    cells: rawCells
      .map(parseCell)
      .filter((cell): cell is NotebookCell => cell !== null),
  };
}
