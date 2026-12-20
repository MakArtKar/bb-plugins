// One board: an Excalidraw scene whose embeddable elements are live cards.
// Edits go to the server element by element; other windows and agents' edits
// come back through the "board" signal and merge with Excalidraw's own rule.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaptureUpdateAction, convertToExcalidrawElements, Excalidraw, reconcileElements, restoreElements } from "@excalidraw/excalidraw";
import { experimental_useAppPanel as useAppPanel, experimental_useCodeTheme as useCodeTheme, type NewThreadRequest, useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import type { Card, contract } from "../contract";
import { AddCard } from "./add-card";
import { CardView } from "./card";
import { PROMPTS_TAB } from "./prompts";

(window as any).EXCALIDRAW_ASSET_PATH ??= "/api/v1/plugins/boards/http/";

const CLIENT = crypto.randomUUID();
const SAVE_DELAY = 400;
const RETRY_DELAY = 3000;
const PANEL_OPENS = 400;
/** The canvas is transparent over bb's own background, so there is no background to pick. */
const UI_OPTIONS = { canvasActions: { changeViewBackgroundColor: false } };
const stamp = (e: { version: number; versionNonce: number }) => `${e.version}:${e.versionNonce}`;

export const cardOf = (element: any): Card | null =>
  element.customData?.card ?? (element.type === "embeddable" && /^https?:/.test(element.link ?? "") ? { kind: "url", url: element.link } : null);

export default function Board({ boardId }: { boardId: string }) {
  const rpc = useRpc<typeof contract>();
  const navigate = useBbNavigate();
  const panel = useAppPanel();
  const { mode } = useCodeTheme();
  const connection = useRealtimeConnectionState();
  const [api, setApi] = useState<any>(null);
  const [initial, setInitial] = useState<any>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [cardSelected, setCardSelected] = useState(false);

  /** Versions the server has, so only real changes are sent. */
  const synced = useRef(new Map<string, string>());
  const files = useRef(new Set<string>());
  const seq = useRef(0);
  const apiRef = useRef<any>(null);
  apiRef.current = api;
  const timer = useRef<number | undefined>(undefined);
  const viewKey = `boards.view.${boardId}`;

  const push = useCallback(async () => {
    const scene = apiRef.current;
    if (scene === null) return;
    const dirty = scene.getSceneElementsIncludingDeleted().filter((e: any) => synced.current.get(e.id) !== stamp(e));
    const added = Object.values(scene.getFiles()).filter((f: any) => !files.current.has(f.id)) as any[];
    if (dirty.length === 0 && added.length === 0) return;
    const sent = dirty.map((e: any) => [e.id, stamp(e)] as const);
    try {
      // Excalidraw leaves keys set to undefined, which the RPC check refuses.
      await rpc.call("board_save", JSON.parse(JSON.stringify({ id: boardId, client: CLIENT, elements: dirty, files: added })));
      for (const [id, version] of sent) synced.current.set(id, version);
      for (const file of added) files.current.add(file.id);
      setProblem(null);
    } catch (cause) {
      setProblem(`Не сохранено: ${cause instanceof Error ? cause.message : cause}. Повторяю…`);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(push, RETRY_DELAY);
    }
  }, [rpc, boardId]);

  /** One pull at a time; each starts from what the previous one read. */
  const queue = useRef(Promise.resolve());
  const pull = useCallback(() => {
    queue.current = queue.current.then(async () => {
      const got = await rpc.call("board_get", { id: boardId, since: seq.current });
      seq.current = got.seq;
      const remote = restoreElements(got.elements as any, null);
      for (const file of got.files) files.current.add(file.id);
      for (const e of got.elements) synced.current.set(e.id, stamp(e));
      const scene = apiRef.current;
      if (scene === null) {
        const library = await rpc.call("library_get", null).catch(() => ({ items: [] }));
        const view = JSON.parse(localStorage.getItem(viewKey) ?? "null");
        setInitial({ elements: remote, files: Object.fromEntries(got.files.map((f) => [f.id, f])), libraryItems: library.items, appState: { ...view, viewBackgroundColor: "transparent" }, scrollToContent: view === null });
      } else {
        if (got.files.length > 0) scene.addFiles(got.files);
        if (remote.length > 0)
          scene.updateScene({ elements: reconcileElements(scene.getSceneElementsIncludingDeleted(), remote as any, scene.getAppState()), captureUpdate: CaptureUpdateAction.NEVER });
        if (got.drafts) await draw(scene);
      }
    }).catch((cause) => setProblem(cause instanceof Error ? cause.message : String(cause)));
    async function draw(scene: any) {
      const { skeletons } = await rpc.call("drafts_take", { id: boardId });
      if (skeletons.length === 0) return;
      const drawn = convertToExcalidrawElements(skeletons as any, { regenerateIds: false });
      const ids = new Set(drawn.map((e) => e.id));
      scene.updateScene({ elements: [...scene.getSceneElementsIncludingDeleted().filter((e: any) => !ids.has(e.id)), ...drawn], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    }
  }, [rpc, boardId, viewKey]);

  // The first read, every reconnect, and once the editor is up (for drafts queued before).
  useEffect(() => { if (connection === "connected" || initial === null) pull(); }, [pull, connection, api]); // eslint-disable-line
  useRealtime("board", (payload: any) => { if (payload?.id === boardId && payload.client !== CLIENT) pull(); });
  useEffect(() => () => { window.clearTimeout(timer.current); void push(); }, [push]);

  const onChange = useCallback((elements: readonly any[], appState: any) => {
    const selected = elements.filter((e) => appState.selectedElementIds[e.id]);
    setCardSelected(selected.length === 1 && selected[0].customData?.card !== undefined);
    localStorage.setItem(viewKey, JSON.stringify({ scrollX: appState.scrollX, scrollY: appState.scrollY, zoom: appState.zoom }));
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(push, SAVE_DELAY);
  }, [push, viewKey]);

  const middle = () => {
    const s = api.getAppState();
    return { x: Math.round(-s.scrollX + s.width / s.zoom.value / 2), y: Math.round(-s.scrollY + s.height / s.zoom.value / 2) };
  };
  const add = async (card: Card, size: { width: number; height: number }) => {
    const { x, y } = middle();
    await rpc.call("card_add", { board: boardId, card, x: x - size.width / 2, y: y - size.height / 2, ...size });
    setAdding(false);
  };
  const prompt = async (request: NewThreadRequest) => {
    // The panel narrows the board; open it first, so the card lands in what is still in view.
    panel.openTab({ tab: PROMPTS_TAB });
    await new Promise((resolve) => setTimeout(resolve, PANEL_OPENS));
    const { id } = await rpc.call("prompt_start", { board: boardId, request: JSON.parse(JSON.stringify(request)), ...middle() });
    setAdding(false);
    panel.openTab({ tab: PROMPTS_TAB, target: { thread: id } });
  };
  const changeCard = useCallback((id: string, card: Card) => {
    const scene = apiRef.current;
    scene.updateScene({
      elements: scene.getSceneElementsIncludingDeleted().map((e: any) =>
        e.id === id ? { ...e, customData: { ...e.customData, card }, version: e.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) } : e),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
  }, []);
  const renderCard = useCallback((element: any) => {
    const card = cardOf(element);
    return card === null ? null : <CardView key={element.id} id={element.id} card={card} onChange={changeCard} />;
  }, [changeCard]);
  const valid = useMemo(() => () => true, []);

  if (initial === null) return <p role="status" className="p-5 text-sm text-muted-foreground">{problem ?? "Открываю доску…"}</p>;
  return (
    <div className="boards-canvas relative h-full w-full" data-card-selected={cardSelected || undefined}>
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={initial}
        theme={mode}
        langCode="ru-RU"
        UIOptions={UI_OPTIONS}
        onChange={onChange}
        onLibraryChange={(items) => void rpc.call("library_set", { items: items as any }).catch((cause: Error) => setProblem(cause.message))}
        validateEmbeddable={valid}
        renderEmbeddable={renderCard}
        onLinkOpen={(element, event) => { if (element.customData?.card) event.preventDefault(); }}
        renderTopRightUI={(narrow) => (
          /* Excalidraw's narrow toolbar has no room beside it: with the right panel open these go under it. */
          <div className={narrow ? "absolute left-0 top-14 flex gap-2" : "flex gap-2"}>
            <Button variant="outline" onClick={() => navigate.toPluginPanel("boards")}>Все доски</Button>
            <Button onClick={() => setAdding(true)}>+ Карточка</Button>
          </div>
        )}
      />
      {problem === null ? null : <p role="alert" className="absolute bottom-16 left-1/2 z-10 -translate-x-1/2 rounded-md border border-border bg-background px-3 py-1.5 text-sm text-destructive">{problem}</p>}
      <AddCard open={adding} onClose={() => setAdding(false)} onAdd={add} onPrompt={prompt} />
    </div>
  );
}
