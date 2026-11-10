// Fetches the PDF and picks a renderer. Touch browsers show only the first page
// of a PDF in an iframe and cannot scroll it, so they get PdfPages; everywhere
// else the browser's own viewer keeps its search, zoom and print.
import { useEffect, useMemo, useState } from "react";
import { experimental_Icon as Icon, type PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";
import { PdfPages } from "@/components/pdf-pages";
import { fileUrl } from "@/lib/file-url";

const PDF_MIME_TYPE = "application/pdf";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; blob: Blob };

async function fetchPdf(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { credentials: "same-origin", signal });
  if (!response.ok) throw new Error(`PDF request failed with status ${response.status}.`);
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== PDF_MIME_TYPE) throw new Error("The file response was not a PDF.");
  return response.blob();
}

function isTouchDevice(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}

function Status({ label, text }: { label: string; text: string }) {
  return (
    <div
      className="flex h-full min-h-0 items-center justify-center gap-2 text-sm text-muted-foreground"
      role="status"
      aria-label={label}
    >
      <Icon name="Spinner" className="size-4 animate-spin" aria-hidden />
      {text}
    </div>
  );
}

function Failure({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex h-full min-h-0 items-center justify-center p-6">
      <div className="max-w-md space-y-3 text-center" role="alert">
        <p className="text-sm text-destructive">Failed to load PDF: {message}</p>
        <button
          type="button"
          className="inline-flex h-8 items-center justify-center rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-state-hover"
          onClick={onRetry}
        >
          Retry
        </button>
      </div>
    </div>
  );
}

function PdfFrame({ blob, title }: { blob: Blob; title: string }) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);

  if (url === null) return null;
  return <iframe src={url} title={title} className="block h-full w-full border-0" />;
}

export function PdfViewer({ path, source, Original }: PluginFileOpenerProps) {
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const url = useMemo(
    () => fileUrl(path, source),
    [path, source.environmentId, source.experimental_hostId, source.kind, source.projectId, source.threadId],
  );

  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    setFailure(null);
    setState({ status: "loading" });
    fetchPdf(url, controller.signal)
      .then((blob) => {
        if (!controller.signal.aborted) setState({ status: "ready", blob });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [attempt, url]);

  if (url === null) return <Original />;
  const message = failure ?? (state.status === "error" ? state.message : null);
  if (message !== null) return <Failure message={message} onRetry={() => setAttempt((n) => n + 1)} />;
  if (state.status !== "ready") return <Status label={`Loading ${path}`} text="Loading PDF…" />;
  return isTouchDevice() ? (
    <PdfPages blob={state.blob} onError={setFailure} loading={<Status label={`Rendering ${path}`} text="Rendering PDF…" />} />
  ) : (
    <PdfFrame blob={state.blob} title={path} />
  );
}
