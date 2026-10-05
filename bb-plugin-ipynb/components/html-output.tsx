// Shows a text/html output (pandas tables, styled reports) in a sandboxed
// iframe. The sandbox omits allow-scripts, so notebook HTML can never run
// code in BB's origin; allow-same-origin only lets this component measure the
// document to size the frame to its content.
import { useEffect, useRef, useState } from "react";

interface FrameTheme {
  mode: "dark" | "light";
  color: string;
  fontFamily: string;
}

function frameDocument(html: string, theme: FrameTheme): string {
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>
:root { color-scheme: ${theme.mode}; }
html, body { margin: 0; padding: 0; background: transparent; }
body {
  color: ${theme.color};
  font-family: ${theme.fontFamily};
  font-size: 12px;
  line-height: 1.5;
  overflow-x: auto;
  overflow-y: hidden;
  word-wrap: break-word;
}
img, svg { max-width: 100%; height: auto; }
pre { white-space: pre-wrap; }
table { border-collapse: collapse; border-spacing: 0; border: none; font-size: 12px; }
thead { border-bottom: 1px solid color-mix(in srgb, currentColor 35%, transparent); vertical-align: bottom; }
th, td { padding: 4px 8px; text-align: right; vertical-align: middle; border: none; white-space: nowrap; }
th { font-weight: 600; }
tbody tr:nth-child(odd) { background: color-mix(in srgb, currentColor 5%, transparent); }
tbody tr:hover { background: color-mix(in srgb, currentColor 11%, transparent); }
a { color: inherit; }
</style></head><body>${html}</body></html>`;
}

export function HtmlOutput({ html, mode }: { html: string; mode: "dark" | "light" }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(0);
  const [theme, setTheme] = useState<FrameTheme | null>(null);

  // Read the panel's text color and font so the frame matches the host theme.
  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const style = getComputedStyle(frame);
    setTheme({ mode, color: style.color, fontFamily: style.fontFamily });
  }, [mode]);

  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null || theme === null) return;
    let observer: ResizeObserver | null = null;
    const measure = () => {
      const doc = frame.contentDocument;
      if (doc?.documentElement) setHeight(doc.documentElement.scrollHeight);
    };
    const onLoad = () => {
      measure();
      observer?.disconnect();
      const body = frame.contentDocument?.body;
      if (body) {
        observer = new ResizeObserver(measure);
        observer.observe(body);
      }
    };
    frame.addEventListener("load", onLoad);
    return () => {
      frame.removeEventListener("load", onLoad);
      observer?.disconnect();
    };
  }, [theme]);

  return (
    <iframe
      ref={frameRef}
      title="HTML output"
      sandbox="allow-same-origin"
      srcDoc={theme === null ? undefined : frameDocument(html, theme)}
      className="block w-full border-0 bg-transparent"
      style={{ height }}
    />
  );
}
