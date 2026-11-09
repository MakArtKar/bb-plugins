// A scrolling column of PDF pages drawn on canvases with pdf.js. Only pages near
// the viewport hold a canvas, since phones cap the total canvas memory per tab.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { openPdf } from "@/lib/pdfjs";

const MAX_PIXEL_RATIO = 2;
const RENDER_MARGIN = "1500px 0px";

type PageSize = { width: number; height: number };

type LoadedPdf = { document: PDFDocumentProxy; sizes: PageSize[] };

function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "RenderingCancelledException";
}

function PdfPage({
  document,
  pageNumber,
  size,
  width,
  scroller,
  onError,
}: {
  document: PDFDocumentProxy;
  pageNumber: number;
  size: PageSize;
  width: number;
  scroller: HTMLElement;
  onError: (message: string) => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      root: scroller,
      rootMargin: RENDER_MARGIN,
    });
    observer.observe(frameRef.current!);
    return () => observer.disconnect();
  }, [scroller]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!near || canvas === null) return;
    let cancelled = false;
    let task: RenderTask | null = null;
    void document
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled) return;
        const scale = (width / size.width) * Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
        const viewport = page.getViewport({ scale });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        task = page.render({ canvas, viewport });
        return task.promise;
      })
      .catch((error: unknown) => {
        if (!cancelled && !isCancelled(error)) onError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      task?.cancel();
      // Zero the backing store: iOS frees canvas memory only when it shrinks.
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [document, near, onError, pageNumber, size.width, width]);

  return (
    <div
      ref={frameRef}
      className="bg-white shadow-sm"
      style={{ width, height: Math.floor((width * size.height) / size.width) }}
    >
      {near ? <canvas ref={canvasRef} className="block h-full w-full" /> : null}
    </div>
  );
}

export function PdfPages({
  blob,
  loading,
  onError,
}: {
  blob: Blob;
  loading: ReactNode;
  onError: (message: string) => void;
}) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [pdf, setPdf] = useState<LoadedPdf | null>(null);

  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<typeof openPdf> | null = null;
    setPdf(null);
    void blob
      .arrayBuffer()
      .then(async (data) => {
        if (cancelled) return;
        task = openPdf(data);
        const document = await task.promise;
        const pageNumbers = Array.from({ length: document.numPages }, (_, index) => index + 1);
        const sizes = await Promise.all(
          pageNumbers.map(async (pageNumber) => {
            const { width, height } = (await document.getPage(pageNumber)).getViewport({ scale: 1 });
            return { width, height };
          }),
        );
        if (!cancelled) setPdf({ document, sizes });
      })
      .catch((error: unknown) => {
        if (!cancelled) onError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      void task?.destroy();
    };
  }, [blob, onError]);

  useEffect(() => {
    if (scroller === null) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scroller]);

  return (
    <div ref={setScroller} className="h-full min-h-0 overflow-y-auto overscroll-contain bg-muted">
      {pdf === null || scroller === null || width === 0 ? (
        loading
      ) : (
        <div className="flex flex-col items-center gap-2">
          {pdf.sizes.map((size, index) => (
            <PdfPage
              key={index}
              document={pdf.document}
              pageNumber={index + 1}
              size={size}
              width={width}
              scroller={scroller}
              onError={onError}
            />
          ))}
        </div>
      )}
    </div>
  );
}
