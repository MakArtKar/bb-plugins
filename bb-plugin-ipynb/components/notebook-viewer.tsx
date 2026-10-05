// The `.ipynb` file opener: loads the notebook through BB's file API and
// renders markdown, highlighted code, and saved outputs like Jupyter does.
// "Raw" switches to BB's own preview of the JSON.
import { useEffect, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import {
  Markdown,
  experimental_SourceCode as SourceCode,
  experimental_useCodeTheme as useCodeTheme,
  useBbContext,
  useSdk,
  type MarkdownProps,
  type PluginFileOpenerProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { HtmlOutput } from "@/components/html-output";
import { basePalette, cssColor, parseAnsi, type AnsiSegment } from "@/lib/ansi";
import { fileUrl } from "@/lib/file-url";
import { normalizeMath } from "@/lib/math";
import {
  codeCellFileName,
  hashText,
  parseNotebook,
  type Notebook,
  type NotebookCell,
  type NotebookOutput,
} from "@/lib/notebook";
import { chooseDisplay, splitAttachments } from "@/lib/outputs";
import { resolveWidget, widgetModelId, type WidgetModels, type WidgetView } from "@/lib/widgets";
import { cn } from "@/lib/utils";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; notebook: Notebook };

function useNotebook(url: string | null, reloadKey: number): LoadState {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    setState((previous) => (previous.status === "ready" ? previous : { status: "loading" }));
    fetch(url, { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Request failed with status ${response.status}.`);
        return parseNotebook(await response.text());
      })
      .then(
        (notebook) => {
          if (!controller.signal.aborted) setState({ status: "ready", notebook });
        },
        (cause: unknown) => {
          if (controller.signal.aborted) return;
          setState({
            status: "error",
            message: cause instanceof Error ? cause.message : String(cause),
          });
        },
      );
    return () => controller.abort();
  }, [url, reloadKey]);
  return state;
}

/**
 * Lets Markdown resolve relative links and images (`![](plots/a.png)`)
 * against the notebook's own folder. Only workspace files have a known root.
 */
function useMarkdownDocument({
  path,
  source,
}: Pick<PluginFileOpenerProps, "path" | "source">): MarkdownProps["experimental_document"] {
  const sdk = useSdk();
  const context = useBbContext();
  const threadId = source.threadId ?? context.threadId;
  const { environmentId } = source;
  const [rootPath, setRootPath] = useState<string | null>(null);
  useEffect(() => {
    setRootPath(null);
    if (source.kind !== "workspace" || environmentId === null) return;
    let cancelled = false;
    sdk.environments.get({ environmentId }).then(
      (environment) => {
        if (!cancelled) setRootPath(environment.path ?? null);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [sdk, source.kind, environmentId]);
  return useMemo(() => {
    if (rootPath === null || threadId === null || environmentId === null) return undefined;
    return {
      threadId,
      rootPath,
      target: { kind: "workspace", environmentId, path: path.replace(/^\/+/, "") },
    };
  }, [rootPath, threadId, environmentId, path]);
}

// Outputs -----------------------------------------------------------------

function AnsiText({ segments, palette }: { segments: AnsiSegment[]; palette: string[] }) {
  return (
    <>
      {segments.map((segment, index) => {
        const { style } = segment;
        if (style.fg === null && style.bg === null && !style.bold && !style.dim && !style.italic && !style.underline) {
          return segment.text;
        }
        const css: CSSProperties = {
          color: style.fg ? cssColor(style.fg, palette) : undefined,
          backgroundColor: style.bg ? cssColor(style.bg, palette) : undefined,
          fontWeight: style.bold ? 600 : undefined,
          opacity: style.dim ? 0.7 : undefined,
          fontStyle: style.italic ? "italic" : undefined,
          textDecoration: style.underline ? "underline" : undefined,
        };
        return (
          <span key={index} style={css}>
            {segment.text}
          </span>
        );
      })}
    </>
  );
}

function TextOutput({
  text,
  palette,
  tone = "default",
}: {
  text: string;
  palette: string[];
  tone?: "default" | "stderr" | "error";
}) {
  const segments = useMemo(() => parseAnsi(text), [text]);
  return (
    <pre
      className={cn(
        "max-h-[32rem] overflow-auto whitespace-pre-wrap break-words rounded-md px-3 py-2 font-mono text-xs leading-relaxed",
        tone === "default" && "bg-muted/40",
        tone === "stderr" && "bg-destructive/10",
        tone === "error" && "bg-destructive/10",
      )}
    >
      <AnsiText segments={segments} palette={palette} />
    </pre>
  );
}

function Note({ children }: { children: string }) {
  return <p className="text-xs italic text-muted-foreground">{children}</p>;
}

const BAR_COLORS: Readonly<Record<Extract<WidgetView, { kind: "progress" }>["barStyle"], string>> = {
  success: "bg-emerald-500",
  danger: "bg-red-500",
  warning: "bg-amber-500",
  info: "bg-sky-500",
  "": "bg-sky-500",
};

function WidgetOutput({ view }: { view: WidgetView }) {
  if (view.kind === "text") {
    return <div className="whitespace-pre-wrap break-words text-xs">{view.text}</div>;
  }
  return (
    <div className="flex min-w-0 items-center gap-2 font-mono text-xs">
      {view.prefix ? <span className="shrink-0 whitespace-pre">{view.prefix}</span> : null}
      <div
        className="h-2 min-w-16 flex-1 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={Math.round(view.fraction * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={cn("h-full rounded-full", BAR_COLORS[view.barStyle])}
          style={{ width: `${view.fraction * 100}%` }}
        />
      </div>
      {view.suffix ? (
        <span className="min-w-0 truncate whitespace-pre text-muted-foreground">{view.suffix}</span>
      ) : null}
    </div>
  );
}

function DisplayOutput({
  output,
  palette,
  mode,
  widgetModels,
}: {
  output: Extract<NotebookOutput, { kind: "display" }>;
  palette: string[];
  mode: "dark" | "light";
  widgetModels: WidgetModels;
}) {
  const choice = useMemo(() => chooseDisplay(output.data), [output.data]);
  const modelId = widgetModelId(output.data);
  const widget = useMemo(
    () => (modelId === null ? null : resolveWidget(widgetModels, modelId)),
    [modelId, widgetModels],
  );
  if (widget !== null) return <WidgetOutput view={widget} />;
  switch (choice.kind) {
    case "image": {
      const meta = output.metadata[choice.mime];
      const size = typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : {};
      return (
        <img
          src={choice.src}
          alt="Cell output"
          className="block h-auto max-w-full"
          style={{
            width: typeof size.width === "number" ? size.width : undefined,
          }}
        />
      );
    }
    case "html":
      return (
        <div className="space-y-1">
          <HtmlOutput html={choice.html} mode={mode} />
          {choice.hasScripts ? (
            <Note>Interactive output: scripts don't run in this preview.</Note>
          ) : null}
        </div>
      );
    case "markdown":
      return <Markdown content={choice.markdown} className="min-w-0" />;
    case "json":
      return <TextOutput text={choice.text} palette={palette} />;
    case "text":
      // A widget without saved state shows its text fallback, as JupyterLab
      // does when no kernel is attached.
      return <TextOutput text={choice.text} palette={palette} />;
    case "unsupported":
      return <Note>{`Unsupported output (${choice.mimes.join(", ") || "empty"}).`}</Note>;
  }
}

function Output({
  output,
  palette,
  mode,
  widgetModels,
}: {
  output: NotebookOutput;
  palette: string[];
  mode: "dark" | "light";
  widgetModels: WidgetModels;
}) {
  switch (output.kind) {
    case "stream":
      return (
        <TextOutput
          text={output.text}
          palette={palette}
          tone={output.name === "stderr" ? "stderr" : "default"}
        />
      );
    case "error":
      return <TextOutput text={output.traceback} palette={palette} tone="error" />;
    case "display":
      return <DisplayOutput output={output} palette={palette} mode={mode} widgetModels={widgetModels} />;
  }
}

// Cells -------------------------------------------------------------------

function Prompt({ label, count }: { label: string; count: number | null }) {
  return (
    <div className="mb-1 select-none font-mono text-[11px] text-muted-foreground">
      {label} [{count ?? " "}]
    </div>
  );
}

function MarkdownCell({
  source,
  attachments,
  document,
}: {
  source: string;
  attachments: Extract<NotebookCell, { kind: "markdown" }>["attachments"];
  document: MarkdownProps["experimental_document"];
}) {
  const parts = useMemo(() => splitAttachments(source, attachments), [source, attachments]);
  return (
    <div className="min-w-0 space-y-2">
      {parts.map((part, index) =>
        part.kind === "image" ? (
          <img key={index} src={part.src} alt={part.alt} className="block h-auto max-w-full" />
        ) : (
          <Markdown
            key={index}
            content={normalizeMath(part.text)}
            experimental_document={document}
            className="min-w-0"
          />
        ),
      )}
    </div>
  );
}

function Cell({
  cell,
  index,
  notebookPath,
  notebook,
  palette,
  mode,
  document,
}: {
  cell: NotebookCell;
  index: number;
  notebookPath: string;
  notebook: Notebook;
  palette: string[];
  mode: "dark" | "light";
  document: MarkdownProps["experimental_document"];
}) {
  switch (cell.kind) {
    case "markdown":
      return cell.source.trim() === "" ? null : (
        <MarkdownCell source={cell.source} attachments={cell.attachments} document={document} />
      );
    case "raw":
      return cell.source.trim() === "" ? null : (
        <pre className="overflow-auto whitespace-pre-wrap rounded-md border border-dashed border-border px-3 py-2 font-mono text-xs text-muted-foreground">
          {cell.source}
        </pre>
      );
    case "code":
      return (
        <div className="min-w-0">
          <Prompt label="In" count={cell.executionCount} />
          <div className="overflow-hidden rounded-md border border-border">
            <SourceCode
              content={cell.source}
              // BB's highlighter caches by path, so every cell revision needs
              // its own; the file name's extension picks the grammar.
              path={`${notebookPath}/${index}-${hashText(cell.source)}/${codeCellFileName(cell.source, notebook.fileExtension)}`}
              overflow="wrap"
            />
          </div>
          {cell.outputs.length > 0 ? (
            <div className="mt-2 space-y-2">
              {cell.outputs.map((output, index) => (
                <div key={index} className="min-w-0">
                  {output.kind === "display" && output.executionCount !== null ? (
                    <Prompt label="Out" count={output.executionCount} />
                  ) : null}
                  <Output
                    output={output}
                    palette={palette}
                    mode={mode}
                    widgetModels={notebook.widgetModels}
                  />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      );
  }
}

function NotebookBody({
  notebook,
  notebookPath,
  document,
}: {
  notebook: Notebook;
  notebookPath: string;
  document: MarkdownProps["experimental_document"];
}) {
  const codeTheme = useCodeTheme();
  const palette = useMemo(
    () => basePalette(codeTheme.theme?.colors ?? null),
    [codeTheme.theme],
  );
  if (notebook.cells.length === 0) {
    return <p className="p-6 text-center text-sm text-muted-foreground">This notebook has no cells.</p>;
  }
  return (
    <div className="mx-auto max-w-5xl space-y-5 px-4 py-4">
      {notebook.cells.map((cell, index) => (
        <Cell
          key={`${index}:${cell.id}`}
          cell={cell}
          index={index}
          notebookPath={notebookPath}
          notebook={notebook}
          palette={palette}
          mode={codeTheme.mode}
          document={document}
        />
      ))}
    </div>
  );
}

// Opener ------------------------------------------------------------------

export function NotebookViewer({ path, source, Original }: PluginFileOpenerProps) {
  const [view, setView] = useState<"notebook" | "raw">("notebook");
  const [reloadKey, setReloadKey] = useState(0);
  const url = useMemo(
    () => fileUrl(path, source),
    // `source` is a fresh object per render; depend on its fields.
    [path, source.kind, source.environmentId, source.projectId, source.threadId, source.experimental_hostId],
  );
  const state = useNotebook(url, reloadKey);
  const document = useMarkdownDocument({ path, source });

  if (url === null) return <Original />;

  const summary =
    state.status === "ready"
      ? [state.notebook.kernelName ?? state.notebook.language, `${state.notebook.cells.length} cells`].join(" · ")
      : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate pl-1 text-xs text-muted-foreground">{summary}</span>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          aria-label="Reload notebook"
          onClick={() => setReloadKey((key) => key + 1)}
        >
          <Icon name="ArrowReloadHorizontal" fallback="RotateCcw" className="size-3.5" />
        </Button>
        <div className="flex rounded-md border border-border p-0.5" role="tablist" aria-label="View">
          {(["notebook", "raw"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={view === option}
              className={cn(
                "rounded px-2 py-0.5 text-xs font-medium transition-colors",
                view === option
                  ? "bg-state-active text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setView(option)}
            >
              {option === "notebook" ? "Notebook" : "Raw"}
            </button>
          ))}
        </div>
      </div>
      <div className="relative min-h-0 flex-1 overflow-auto">
        {view === "raw" ? (
          <Original />
        ) : state.status === "loading" ? (
          <div
            className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"
            role="status"
          >
            <span className="size-4 animate-spin rounded-full border-2 border-border border-t-foreground" />
            Loading notebook…
          </div>
        ) : state.status === "error" ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="max-w-md space-y-3 text-center" role="alert">
              <p className="text-sm text-destructive">Failed to open notebook: {state.message}</p>
              <Button variant="outline" size="sm" onClick={() => setView("raw")}>
                Show raw file
              </Button>
            </div>
          </div>
        ) : (
          <NotebookBody notebook={state.notebook} notebookPath={path} document={document} />
        )}
      </div>
    </div>
  );
}
