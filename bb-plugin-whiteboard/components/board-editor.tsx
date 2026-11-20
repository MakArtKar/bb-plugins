// An Excalidraw canvas bound to one board file.
//
// Saving: every change to the elements is written back to the file after a
// short pause, guarded by the file's sha256 (compare-and-swap).
// Outside edits: while there are no unsaved local changes the file is read
// again every POLL_MS; when its sha256 changed (an agent wrote it), the scene
// is replaced with the file's elements. A save that meets an outside edit
// (conflict) loads the file instead of overwriting it.
import { useCallback, useEffect, useRef, useState } from "react";
import { Excalidraw, restoreElements, serializeAsJSON } from "@excalidraw/excalidraw";
import "../generated/excalidraw.css";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { EMPTY_BOARD, readBoard, writeBoard, type BoardLocation } from "@/lib/board-file";

const SAVE_DELAY_MS = 700;
const POLL_MS = 2_000;

// Loose shapes: Excalidraw's own types are not exported from the package root.
type Element = { version: number; isDeleted?: boolean } & Record<string, unknown>;
type Api = {
  updateScene(scene: { elements?: readonly unknown[]; appState?: Record<string, unknown> }): void;
  addFiles(files: unknown[]): void;
  getSceneElementsIncludingDeleted(): readonly Element[];
  scrollToContent(target?: unknown, options?: { fitToContent?: boolean }): void;
};
type Board = { elements: unknown[]; appState: Record<string, unknown>; files: Record<string, unknown> };
type SaveState = "saved" | "pending" | "saving" | "error";

function sceneVersion(elements: readonly Element[]): number {
  let sum = 0;
  for (const element of elements) sum += element.version;
  return sum * 31 + elements.length;
}

function parseBoard(text: string): Board {
  const data = JSON.parse(text.trim() === "" ? EMPTY_BOARD : text) as Partial<Board>;
  return {
    elements: Array.isArray(data.elements) ? data.elements : [],
    appState: data.appState && typeof data.appState === "object" ? data.appState : {},
    files: data.files && typeof data.files === "object" ? data.files : {},
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useDarkTheme(): boolean {
  const read = () => document.documentElement.classList.contains("dark");
  const [dark, setDark] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

export function BoardEditor({ location }: { location: BoardLocation }) {
  const sdk = useSdk();
  const dark = useDarkTheme();
  const [initial, setInitial] = useState<Board | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [notice, setNotice] = useState<string | null>(null);

  const api = useRef<Api | null>(null);
  const sha = useRef<string | null>(null);
  const savedVersion = useRef<number | null>(null);
  const pending = useRef<{ elements: readonly Element[]; appState: unknown; files: unknown } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busy = useRef(false);
  /** Live elements in the last accepted scene; an empty scene after that is a reset, not an edit. */
  const liveCount = useRef(0);
  const fitted = useRef(false);
  const unmounting = useRef(false);

  // Replaces the scene with the file's content, without saving it back.
  const applyRemote = useCallback((text: string, nextSha: string) => {
    const board = parseBoard(text);
    sha.current = nextSha;
    const target = api.current;
    if (!target) return;
    const wasEmpty = target.getSceneElementsIncludingDeleted().every((element) => element.isDeleted);
    const elements = restoreElements(board.elements as never, null);
    target.addFiles(Object.values(board.files));
    target.updateScene({ elements });
    const scene = target.getSceneElementsIncludingDeleted();
    savedVersion.current = sceneVersion(scene);
    liveCount.current = Math.max(liveCount.current, scene.length);
    if (wasEmpty) target.scrollToContent(undefined, { fitToContent: true });
  }, []);

  useEffect(() => {
    let cancelled = false;
    setInitial(null);
    setLoadError(null);
    sha.current = null;
    savedVersion.current = null;
    liveCount.current = 0;
    fitted.current = false;
    readBoard(sdk, location)
      .then((snapshot) => {
        if (cancelled) return;
        sha.current = snapshot.sha256;
        const board = parseBoard(snapshot.text);
        // The scene Excalidraw builds from initialData has these versions, so
        // opening a board does not write it back.
        const restored = restoreElements(board.elements as never, null) as unknown as Element[];
        savedVersion.current = sceneVersion(restored);
        liveCount.current = restored.length;
        setInitial(board);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(message(error));
      });
    return () => {
      cancelled = true;
    };
  }, [sdk, location.hostId, location.path, location.rootPath]);

  const flush = useCallback(async () => {
    timer.current = null;
    const change = pending.current;
    if (!change || busy.current) return;
    pending.current = null;
    busy.current = true;
    setSaveState("saving");
    try {
      const text = serializeAsJSON(change.elements as never, change.appState as never, change.files as never, "local");
      const result = await writeBoard(sdk, location, text, sha.current);
      if (result.outcome === "written") {
        sha.current = result.sha256;
        setSaveState(pending.current ? "pending" : "saved");
      } else {
        const remote = await readBoard(sdk, location);
        applyRemote(remote.text, remote.sha256);
        pending.current = null;
        setNotice("The file was changed outside the board; loaded that version.");
        setSaveState("saved");
      }
    } catch (error) {
      setNotice(`Save failed: ${message(error)}`);
      setSaveState("error");
    } finally {
      busy.current = false;
      if (pending.current && !timer.current) timer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
    }
  }, [sdk, location, applyRemote]);

  const onChange = useCallback(
    (elements: readonly Element[], appState: unknown, files: unknown) => {
      // Excalidraw empties the scene while it unmounts or resets; deleting by
      // hand keeps the elements with isDeleted, so a truly empty list is never
      // an edit. Saving it would wipe the file.
      if (unmounting.current || (elements.length === 0 && liveCount.current > 0)) return;
      const live = elements.filter((element) => !element.isDeleted).length;
      if (!fitted.current && live > 0) {
        fitted.current = true;
        requestAnimationFrame(() => api.current?.scrollToContent(undefined, { fitToContent: true }));
      }
      liveCount.current = Math.max(liveCount.current, elements.length);
      const version = sceneVersion(elements);
      if (version === savedVersion.current) return;
      savedVersion.current = version;
      pending.current = { elements, appState, files };
      setSaveState("pending");
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
    },
    [flush],
  );

  // Pick up outside edits.
  useEffect(() => {
    if (!initial) return;
    const id = setInterval(() => {
      if (busy.current || pending.current) return;
      readBoard(sdk, location)
        .then((remote) => {
          if (busy.current || pending.current || remote.sha256 === sha.current) return;
          applyRemote(remote.text, remote.sha256);
          setNotice(null);
        })
        .catch(() => {});
    }, POLL_MS);
    return () => clearInterval(id);
  }, [sdk, location, initial, applyRemote]);

  // Save what is left when the tab closes.
  useEffect(
    () => () => {
      unmounting.current = true;
      if (timer.current && pending.current && pending.current.elements.length > 0) {
        clearTimeout(timer.current);
        void flush();
      }
    },
    [flush],
  );

  if (loadError) return <p className="p-4 text-sm text-destructive">Cannot open the board: {loadError}</p>;
  if (!initial) return <p className="p-4 text-sm text-muted-foreground">Loading board…</p>;

  const status = saveState === "saved" ? "Saved" : saveState === "error" ? "Not saved" : "Saving…";
  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      <div className="min-h-0 flex-1">
        <Excalidraw
          initialData={{
            elements: initial.elements as never,
            appState: { ...initial.appState, collaborators: undefined } as never,
            files: initial.files as never,
          }}
          excalidrawAPI={(instance) => {
            api.current = instance as unknown as Api;
          }}
          onChange={onChange as never}
          theme={dark ? "dark" : "light"}
          UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false } }}
        />
      </div>
      <div className="pointer-events-none absolute bottom-2 right-3 z-10 rounded bg-background/80 px-2 py-0.5 text-xs text-muted-foreground">
        {notice ? `${notice} · ` : ""}
        {status}
      </div>
    </div>
  );
}
