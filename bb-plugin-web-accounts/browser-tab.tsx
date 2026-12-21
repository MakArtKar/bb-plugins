import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
  experimental_useAppPanel as useAppPanel, experimental_usePluginId as usePluginId, experimental_useTabVisible as useTabVisible,
  useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { tabKeys } from "./keys";
import type { contract } from "./server";

export const TAB = { id: "browser", context: { kind: "thread" }, availability: "fixed" } as const;

/** When each browser window of the thread's agent was opened; empty when it has none. */
export function useWindows(threadId: string): number[] {
  const rpc = useRpc<typeof contract>();
  const [windows, setWindows] = useState<{ threadId: string; since: number[] }>({ threadId, since: [] });
  const read = useCallback(() => {
    rpc.call("threadWindows", { thread: threadId }).then((since) => setWindows({ threadId, since }), () => undefined);
  }, [rpc, threadId]);
  const connection = useRealtimeConnectionState();
  useEffect(read, [read, connection]);
  useRealtime("windows", read);
  return windows.threadId === threadId ? windows.since : [];
}

// Below this width bb's side panel covers the chat.
const WIDE = "(min-width: 1024px)";

/** Reveals the browser tab once for every browser window the thread's agent opens; draws nothing. */
export function OpenBrowserTab({ threadId }: { threadId: string }) {
  const newest = Math.max(0, ...useWindows(threadId));
  const panel = useRef(useAppPanel());
  panel.current = useAppPanel();
  useEffect(() => {
    const key = `web-accounts.shown.${threadId}`;
    if (newest <= Number(localStorage.getItem(key) ?? 0) || !window.matchMedia(WIDE).matches) return;
    // bb declines until the tab itself has learned that the thread has a window.
    let attempts = 0;
    const timer = setInterval(() => {
      const opened = panel.current.openTab({ tab: TAB });
      if (opened) localStorage.setItem(key, String(newest));
      if (opened || ++attempts > 20) clearInterval(timer);
    }, 150);
    return () => clearInterval(timer);
  }, [newest, threadId]);
  return null;
}

interface Tab { id: string; title: string; url: string; profile: string; agent: string; current: boolean }
type FromServer =
  | { type: "tabs"; shown: string | null; tabs: Tab[] }
  | { type: "copied"; text: string }
  | ({ type: "list" } & List);
/** The header of a picture message; `width` and `height` are the page's, not the picture's. */
interface Frame { tab: string; width: number; height: number }
/** The options of a drop-down list on the page; `box` is where the list is, in the page's pixels. */
interface List { box: { x: number; y: number; width: number; height: number }; selected: number; options: { label: string; group: string | null; disabled: boolean }[] }

const modifiersOf = (event: MouseEvent) => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
const siteOf = (url: string) => { try { const { host, pathname } = new URL(url); return host ? `${host}${pathname === "/" ? "" : pathname}` : url; } catch { return url; } };

/** The thread's own tabs, live: the picture comes from the server, the user's clicks and typing go back. */
function useTabs(threadId: string, active: boolean) {
  const pluginId = usePluginId();
  const canvas = useRef<HTMLCanvasElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const size = useRef({ width: 0, height: 0 });
  const [state, setState] = useState<{ shown: string | null; tabs: Tab[] } | null>(null);
  const [drawn, setDrawn] = useState<string | null>(null);
  const [list, setList] = useState<List | null>(null);
  const [lost, setLost] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const send = useCallback((message: object) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    if (!active) return;
    const url = new URL(`/api/v1/plugins/${pluginId}/http/tabs`, window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("thread", threadId);
    const connection = new WebSocket(url);
    socket.current = connection;
    let retry: ReturnType<typeof setTimeout> | undefined, resized: ReturnType<typeof setTimeout> | undefined;
    const view = () => { if (area.current?.clientWidth) send({ type: "view", width: area.current.clientWidth * window.devicePixelRatio }); };
    const observer = new ResizeObserver(() => { clearTimeout(resized); resized = setTimeout(view, 200); });
    if (area.current) observer.observe(area.current);

    // packFrame in server.ts makes these messages.
    const draw = async (message: ArrayBuffer) => {
      const start = 2 + new DataView(message).getUint16(0);
      const frame = JSON.parse(new TextDecoder().decode(new Uint8Array(message, 2, start - 2))) as Frame;
      const picture = await createImageBitmap(new Blob([new Uint8Array(message, start)], { type: "image/jpeg" }));
      const target = canvas.current;
      if (target && socket.current === connection) {
        if (target.width !== picture.width || target.height !== picture.height) { target.width = picture.width; target.height = picture.height; }
        target.getContext("2d")?.drawImage(picture, 0, 0);
        size.current = { width: frame.width, height: frame.height };
        setDrawn(frame.tab);
      }
      picture.close();
    };
    let drawing = Promise.resolve(); // in the order they came
    connection.binaryType = "arraybuffer";
    connection.onopen = () => { setLost(false); view(); };
    connection.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data !== "string") {
        // The server keeps only a few pictures on their way, and sends the next once one is drawn.
        drawing = drawing.then(() => draw(data)).catch(() => undefined).then(() => send({ type: "ack" }));
        return;
      }
      const message = JSON.parse(data) as FromServer;
      if (message.type === "tabs") setState({ shown: message.shown, tabs: message.tabs });
      else if (message.type === "list") setList(message);
      else void navigator.clipboard.writeText(message.text).catch(() => undefined);
    };
    connection.onclose = () => { if (socket.current !== connection) return; setLost(true); retry = setTimeout(() => setAttempt((value) => value + 1), 2000); };
    return () => { clearTimeout(retry); clearTimeout(resized); observer.disconnect(); socket.current = null; connection.close(); };
  }, [active, attempt, pluginId, send, threadId]);

  useEffect(() => {
    const picture = canvas.current, keys = field.current;
    if (!picture || !keys) return;
    const at = (event: MouseEvent) => {
      const box = picture.getBoundingClientRect();
      const part = (value: number, whole: number) => Math.min(1, Math.max(0, value / whole));
      return { x: part(event.clientX - box.left, box.width) * size.current.width, y: part(event.clientY - box.top, box.height) * size.current.height, modifiers: modifiersOf(event) };
    };
    let pressed = false, move: MouseEvent | null = null, scroll: { event: WheelEvent; dx: number; dy: number } | null = null, frame = 0;
    // Moves and scrolls come faster than the page can use them; send the sum once per drawn frame.
    const flush = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (move) send({ type: "mouse", kind: "move", ...at(move), button: pressed ? "left" : "none", buttons: pressed ? 1 : 0, clicks: 0 });
      if (scroll) send({ type: "wheel", ...at(scroll.event), dx: scroll.dx, dy: scroll.dy });
      move = scroll = null;
    };
    const later = () => { frame ||= requestAnimationFrame(flush); };
    const onDown = (event: MouseEvent) => {
      event.preventDefault();
      keys.focus({ preventScroll: true });
      // The page's own right-click menu opens on the server's screen, where this picture does not show it.
      if (event.button !== 0) return;
      setList(null);
      move = event;
      flush();
      pressed = true;
      send({ type: "mouse", kind: "down", ...at(event), button: "left", buttons: 1, clicks: event.detail });
    };
    const onMove = (event: MouseEvent) => { if (pressed || event.target === picture) { move = event; later(); } };
    const onUp = (event: MouseEvent) => {
      if (!pressed || event.button !== 0) return;
      flush();
      pressed = false;
      send({ type: "mouse", kind: "up", ...at(event), button: "left", buttons: 0, clicks: event.detail });
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      setList(null);
      const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? size.current.height : 1;
      scroll = { event, dx: (scroll?.dx ?? 0) + event.deltaX * unit, dy: (scroll?.dy ?? 0) + event.deltaY * unit };
      later();
    };
    const onMenu = (event: Event) => event.preventDefault();
    const onKey = (event: KeyboardEvent) => {
      const action = tabKeys(event);
      if (action === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "copy" || action === "cut") { if (!event.repeat) send({ type: "copy", cut: action === "cut" }); return; }
      for (const key of action.press) send({ type: "press", keys: key });
    };
    const onText = (event: Event) => {
      if ((event as InputEvent).isComposing || keys.value === "") return;
      send({ type: "type", text: keys.value });
      keys.value = "";
    };
    const onPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      const text = event.clipboardData?.getData("text/plain");
      if (text) send({ type: "paste", text });
    };
    const listeners: [EventTarget, string, (event: never) => void][] = [
      [picture, "mousedown", onDown], [picture, "wheel", onWheel], [picture, "contextmenu", onMenu], [window, "mousemove", onMove], [window, "mouseup", onUp],
      [keys, "keydown", onKey], [keys, "input", onText], [keys, "compositionend", onText], [keys, "paste", onPaste],
    ];
    for (const [target, name, handler] of listeners) target.addEventListener(name, handler as EventListener, { passive: false });
    return () => {
      cancelAnimationFrame(frame);
      for (const [target, name, handler] of listeners) target.removeEventListener(name, handler as EventListener);
    };
  }, [send]);

  /** Where the page's list is in the panel. */
  const place = (box: List["box"]) => {
    const picture = canvas.current, panel = area.current;
    if (!picture || !panel || !size.current.width) return {};
    const scale = picture.clientWidth / size.current.width, top = picture.offsetTop + (box.y + box.height) * scale, below = panel.clientHeight - top;
    const left = Math.max(0, Math.min(picture.offsetLeft + box.x * scale, panel.clientWidth - 160));
    return below >= 140 ? { left, top, maxHeight: below - 8 } : { left, bottom: panel.clientHeight - picture.offsetTop - box.y * scale, maxHeight: Math.max(80, picture.offsetTop + box.y * scale - 8) };
  };
  const closeList = () => { setList(null); field.current?.focus({ preventScroll: true }); };
  return {
    canvas, field, area, state, drawn, lost, list, place, closeList,
    choose: (index: number) => { send({ type: "choose", index }); closeList(); },
    select: (tab: string) => { setList(null); send({ type: "select", tab }); },
  };
}

/** The page's drop-down list, drawn here because Chrome draws it outside the page. */
function PageList({ list, style, onChoose, onClose }: { list: List; style: CSSProperties; onChoose: (index: number) => void; onClose: () => void }) {
  const [picked, setPicked] = useState(list.selected);
  const groups: { label: string | null; items: { label: string; disabled: boolean; index: number }[] }[] = [];
  list.options.forEach(({ label, group, disabled }, index) => {
    if (!groups.length || groups.at(-1)!.label !== group) groups.push({ label: group, items: [] });
    groups.at(-1)!.items.push({ label, disabled, index });
  });
  const items = (group: (typeof groups)[number]) => group.items.map(({ label, disabled, index }) => (
    <option key={index} value={index} disabled={disabled} className="rounded px-2 py-1" onClick={() => onChoose(index)}>{label || " "}</option>
  ));
  return (
    <select autoFocus size={Math.max(2, Math.min(12, list.options.length + groups.filter((group) => group.label !== null).length))} aria-label="Список на странице"
      value={picked} onChange={(event) => setPicked(Number(event.target.value))} onBlur={onClose} style={style}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") onChoose(picked); else onClose();
      }}
      className="absolute z-10 min-w-40 max-w-full overflow-y-auto rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none">
      {groups.map((group, at) => group.label === null ? items(group) : <optgroup key={at} label={group.label}>{items(group)}</optgroup>)}
    </select>
  );
}

function useDocumentVisible() {
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/** The side panel tab: only the tabs this thread's agent opened. */
export function BrowserTab({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof contract>();
  const navigate = useBbNavigate();
  const tabVisible = useTabVisible(), documentVisible = useDocumentVisible();
  const { canvas, field, area, state, drawn, lost, list, place, closeList, choose, select } = useTabs(threadId, tabVisible && documentVisible);
  const [typing, setTyping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = state?.tabs.find((tab) => tab.id === state.shown);
  const profiles = new Set(state?.tabs.map((tab) => tab.profile));

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    setBusy(false);
  };
  const enlarge = () => act(async () => {
    if (!shown) return;
    await rpc.call("show", { profile: shown.profile, agent: shown.agent });
    navigate.toPluginPanel("accounts");
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1">
        <div role="tablist" aria-label="Вкладки агента" className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none]">
          {state?.tabs.map((tab) => (
            <button key={tab.id} type="button" role="tab" aria-selected={tab.id === state.shown} onClick={() => select(tab.id)} title={`${tab.title || tab.url}${tab.current ? "\nАгент сейчас в этой вкладке" : ""}`}
              className={cn("flex h-7 min-w-16 max-w-44 items-center gap-1.5 rounded-md px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab.id === state.shown ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/60")}>
              {tab.current && state.tabs.length > 1 && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />}
              <span className="truncate">{tab.title || siteOf(tab.url)}</span>
            </button>
          ))}
        </div>
        <Button size="icon" variant="ghost" className="size-7 shrink-0 text-muted-foreground" disabled={busy || !shown} onClick={() => void enlarge()}
          aria-label="Открыть крупно на странице «Аккаунты»"><Icon name="Maximize2" className="size-3.5" /></Button>
        <Button size="icon" variant="ghost" className="size-7 shrink-0 text-muted-foreground" disabled={busy || !shown} onClick={() => void act(() => rpc.call("closeThread", { thread: threadId }))}
          aria-label="Закрыть браузер этого треда"><Icon name="X" className="size-3.5" /></Button>
      </div>
      {shown && (
        <p className="flex gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate" title={shown.url}>{siteOf(shown.url)}</span>
          <span className="shrink-0">{profiles.size > 1 ? shown.profile : [...profiles][0]}</span>
        </p>
      )}
      {error && <p role="alert" className="border-b border-border px-3 py-1.5 text-xs text-destructive">{error}</p>}
      <div ref={area} className="relative min-h-0 flex-1 overflow-hidden">
        <canvas ref={canvas} aria-label={shown ? `Страница: ${shown.title || shown.url}` : undefined}
          className={cn("mx-auto block max-h-full max-w-full", (!shown || drawn !== shown.id) && "invisible", typing && "outline outline-1 -outline-offset-1 outline-primary/60")} />
        <textarea ref={field} aria-label="Ввод на страницу" autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false}
          className="pointer-events-none absolute left-0 top-0 size-px resize-none opacity-0" onFocus={() => setTyping(true)} onBlur={() => setTyping(false)} />
        {list && shown && <PageList key={`${list.box.x},${list.box.y}`} list={list} style={place(list.box)} onChoose={choose} onClose={closeList} />}
        {(lost || !shown || drawn !== shown.id) && (
          <p role="status" className="absolute inset-0 flex items-center justify-center bg-background/80 p-6 text-center text-sm text-muted-foreground">
            {lost ? "Связь с браузером прервалась, подключаюсь снова…" : state && !shown ? "Агент закрыл свои вкладки." : "Открываю вкладку…"}
          </p>
        )}
      </div>
    </div>
  );
}
