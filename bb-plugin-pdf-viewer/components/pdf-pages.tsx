// A scrolling column of PDF pages drawn on canvases with pdf.js. Only pages near
// the viewport hold a canvas, since phones cap the total canvas memory per tab.
// Pinch zoom is handled here rather than by the browser, so that pages are drawn
// again from the PDF at the new scale instead of magnifying a bitmap.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { openPdf } from "@/lib/pdfjs";

const MAX_PIXEL_RATIO = 3;
const MAX_ZOOM = 8;
const PAGE_GAP = 8;
const RENDER_MARGIN = "1500px 0px";
// Past this size a page is drawn once at reduced resolution, and a second canvas
// holds the visible part of it at full resolution.
const MAX_PAGE_PIXELS = 4_000_000;
const DETAIL_MARGIN = 200;
const DETAIL_DELAY_MS = 120;

type PageSize = { width: number; height: number };

type LoadedPdf = { document: PDFDocumentProxy; sizes: PageSize[] };

type Region = { x: number; y: number; width: number; height: number };

type View = { zoom: number; left: number; top: number };

const WHOLE_PAGE: Region = { x: 0, y: 0, width: 1, height: 1 };

function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "RenderingCancelledException";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Zero the backing store: iOS frees canvas memory only when it shrinks.
function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

function clearHolder(holder: HTMLElement) {
  holder.querySelectorAll("canvas").forEach(releaseCanvas);
  holder.replaceChildren();
}

// Draws off-screen and swaps the result in, so the previous drawing stays
// visible until the sharper one is ready. Region is in fractions of the page.
function drawRegion(
  page: PDFPageProxy,
  holder: HTMLElement,
  scale: number,
  region: Region,
  onError: (message: string) => void,
): () => void {
  const full = page.getViewport({ scale });
  const left = Math.floor(region.x * full.width);
  const top = Math.floor(region.y * full.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(region.width * full.width);
  canvas.height = Math.ceil(region.height * full.height);
  Object.assign(canvas.style, {
    position: "absolute",
    left: `${(left / full.width) * 100}%`,
    top: `${(top / full.height) * 100}%`,
    width: `${(canvas.width / full.width) * 100}%`,
    height: `${(canvas.height / full.height) * 100}%`,
  });
  const viewport = page.getViewport({ scale, offsetX: -left, offsetY: -top });
  const task = page.render({ canvas, viewport });
  task.promise.then(
    () => {
      clearHolder(holder);
      holder.append(canvas);
    },
    (error: unknown) => {
      releaseCanvas(canvas);
      if (!isCancelled(error)) onError(errorMessage(error));
    },
  );
  return () => task.cancel();
}

function visibleRegion(frame: HTMLElement, scroller: HTMLElement): Region | null {
  const page = frame.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  const left = Math.max(view.left - DETAIL_MARGIN, page.left);
  const right = Math.min(view.right + DETAIL_MARGIN, page.right);
  const top = Math.max(view.top - DETAIL_MARGIN, page.top);
  const bottom = Math.min(view.bottom + DETAIL_MARGIN, page.bottom);
  if (right <= left || bottom <= top) return null;
  return {
    x: (left - page.left) / page.width,
    y: (top - page.top) / page.height,
    width: (right - left) / page.width,
    height: (bottom - top) / page.height,
  };
}

function PdfPage({
  document: pdf,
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
  const baseRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);

  const fullScale = (width / size.width) * Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
  const baseScale = Math.min(fullScale, Math.sqrt(MAX_PAGE_PIXELS / (size.width * size.height)));
  const needsDetail = baseScale < fullScale;

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      root: scroller,
      rootMargin: RENDER_MARGIN,
    });
    observer.observe(frameRef.current!);
    return () => observer.disconnect();
  }, [scroller]);

  useEffect(() => {
    const base = baseRef.current!;
    const detail = detailRef.current!;
    return () => {
      clearHolder(base);
      clearHolder(detail);
    };
  }, []);

  useEffect(() => {
    const holder = baseRef.current!;
    if (!near) {
      clearHolder(holder);
      return;
    }
    let cancelled = false;
    let cancelDraw: (() => void) | null = null;
    pdf.getPage(pageNumber).then(
      (page) => {
        if (!cancelled) cancelDraw = drawRegion(page, holder, baseScale, WHOLE_PAGE, onError);
      },
      (error: unknown) => {
        if (!cancelled) onError(errorMessage(error));
      },
    );
    return () => {
      cancelled = true;
      cancelDraw?.();
    };
  }, [baseScale, near, onError, pageNumber, pdf]);

  useEffect(() => {
    const frame = frameRef.current!;
    const holder = detailRef.current!;
    if (!near || !needsDetail) {
      clearHolder(holder);
      return;
    }
    let cancelled = false;
    let cancelDraw: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      cancelDraw?.();
      cancelDraw = null;
      const region = visibleRegion(frame, scroller);
      if (region === null) {
        clearHolder(holder);
        return;
      }
      pdf.getPage(pageNumber).then(
        (page) => {
          if (!cancelled) cancelDraw = drawRegion(page, holder, fullScale, region, onError);
        },
        (error: unknown) => {
          if (!cancelled) onError(errorMessage(error));
        },
      );
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(update, DETAIL_DELAY_MS);
    };
    schedule();
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      scroller.removeEventListener("scroll", schedule);
      cancelDraw?.();
    };
  }, [fullScale, near, needsDetail, onError, pageNumber, pdf, scroller]);

  return (
    <div
      ref={frameRef}
      className="relative shrink-0 overflow-hidden bg-white shadow-sm"
      style={{ width, height: (width * size.height) / size.width }}
    >
      <div ref={baseRef} className="absolute inset-0" />
      <div ref={detailRef} className="pointer-events-none absolute inset-0" />
    </div>
  );
}

type Pinch = {
  distance: number;
  startX: number;
  startY: number;
  scrollLeft: number;
  scrollTop: number;
  x: number;
  y: number;
  ratio: number;
};

function touchCenter(event: TouchEvent, scroller: HTMLElement) {
  const [a, b] = [event.touches[0], event.touches[1]];
  const rect = scroller.getBoundingClientRect();
  return {
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    x: (a.clientX + b.clientX) / 2 - rect.left,
    y: (a.clientY + b.clientY) / 2 - rect.top,
  };
}

// While the fingers move the content is only transformed. Lifting them commits
// the zoom, which lays the pages out at the new size and draws them again.
function usePinchZoom(scroller: HTMLElement | null, content: HTMLElement | null) {
  const [view, setView] = useState<View>({ zoom: 1, left: 0, top: 0 });
  const zoomRef = useRef(1);

  useLayoutEffect(() => {
    zoomRef.current = view.zoom;
    if (content !== null) content.style.transform = "";
    scroller?.scrollTo(view.left, view.top);
  }, [view]);

  useEffect(() => {
    if (scroller === null || content === null) return;
    let pinch: Pinch | null = null;

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      const { distance, x, y } = touchCenter(event, scroller);
      pinch = {
        distance,
        startX: x,
        startY: y,
        scrollLeft: scroller.scrollLeft,
        scrollTop: scroller.scrollTop,
        x,
        y,
        ratio: 1,
      };
    };

    const onMove = (event: TouchEvent) => {
      if (pinch === null || event.touches.length < 2) return;
      if (event.cancelable) event.preventDefault();
      const { distance, x, y } = touchCenter(event, scroller);
      const zoom = zoomRef.current;
      pinch.ratio = Math.min(Math.max(distance / pinch.distance, 1 / zoom), MAX_ZOOM / zoom);
      pinch.x = x;
      pinch.y = y;
      const shiftX = x + pinch.scrollLeft - (pinch.startX + pinch.scrollLeft) * pinch.ratio;
      const shiftY = y + pinch.scrollTop - (pinch.startY + pinch.scrollTop) * pinch.ratio;
      content.style.transform = `translate(${shiftX}px, ${shiftY}px) scale(${pinch.ratio})`;
    };

    const onEnd = (event: TouchEvent) => {
      if (pinch === null || event.touches.length >= 2) return;
      const { ratio, startX, startY, scrollLeft, scrollTop, x, y } = pinch;
      pinch = null;
      setView({
        zoom: zoomRef.current * ratio,
        left: (startX + scrollLeft) * ratio - x,
        top: (startY + scrollTop) * ratio - y,
      });
    };

    // iOS Safari zooms the whole page through its own gesture events.
    const onGesture = (event: Event) => event.preventDefault();

    scroller.addEventListener("touchstart", onStart, { passive: false });
    scroller.addEventListener("touchmove", onMove, { passive: false });
    scroller.addEventListener("touchend", onEnd);
    scroller.addEventListener("touchcancel", onEnd);
    scroller.addEventListener("gesturestart", onGesture, { passive: false });
    scroller.addEventListener("gesturechange", onGesture, { passive: false });
    return () => {
      scroller.removeEventListener("touchstart", onStart);
      scroller.removeEventListener("touchmove", onMove);
      scroller.removeEventListener("touchend", onEnd);
      scroller.removeEventListener("touchcancel", onEnd);
      scroller.removeEventListener("gesturestart", onGesture);
      scroller.removeEventListener("gesturechange", onGesture);
    };
  }, [content, scroller]);

  return view.zoom;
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
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [pdf, setPdf] = useState<LoadedPdf | null>(null);
  const zoom = usePinchZoom(scroller, content);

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
        if (!cancelled) onError(errorMessage(error));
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

  const pageWidth = width * zoom;

  return (
    <div
      ref={setScroller}
      className="h-full min-h-0 overflow-auto overscroll-contain bg-muted"
      style={{ touchAction: "pan-x pan-y" }}
    >
      {pdf === null || scroller === null || width === 0 ? (
        loading
      ) : (
        <div
          ref={setContent}
          className="flex flex-col items-center"
          style={{ width: pageWidth, gap: PAGE_GAP * zoom, transformOrigin: "0 0" }}
        >
          {pdf.sizes.map((size, index) => (
            <PdfPage
              key={index}
              document={pdf.document}
              pageNumber={index + 1}
              size={size}
              width={pageWidth}
              scroller={scroller}
              onError={onError}
            />
          ))}
        </div>
      )}
    </div>
  );
}
