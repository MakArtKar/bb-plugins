// The "Whiteboard" right-panel tab: the .excalidraw boards of the thread's
// workspace in a picker, the selected board below it, and a button that
// creates a new board under boards/.
import { useCallback, useEffect, useState } from "react";
import { useSdk, type PluginThreadPanelProps } from "@get-bb/plugin-sdk/app";
import { EMPTY_BOARD, threadRoot, writeBoard, type BoardLocation } from "@/lib/board-file";
import { BoardEditor } from "./board-editor";

const SELECTED_KEY = "bb-plugin-whiteboard:selected";

type Workspace = { hostId: string | undefined; path: string };

function slug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9а-яё._-]+/gi, "-").replace(/^-+|-+$/g, "") || "board";
}

export function BoardPanel({ threadId, params }: PluginThreadPanelProps) {
  const sdk = useSdk();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [boards, setBoards] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requested = params && typeof params === "object" && !Array.isArray(params) && typeof params.path === "string" ? params.path : null;
  const [selected, setSelected] = useState<string | null>(() => requested ?? localStorage.getItem(`${SELECTED_KEY}:${threadId}`));

  const refresh = useCallback(async () => {
    try {
      const root = await threadRoot(sdk, threadId);
      setWorkspace({ hostId: root.hostId, path: root.path });
      const listing = await sdk.files.listPaths({
        hostId: root.hostId,
        path: root.path,
        query: ".excalidraw",
        limit: 500,
        includeFiles: true,
        includeDirectories: false,
        includeHidden: false,
      });
      const items = listing.paths;
      setBoards(items.map((item) => item.path).filter((path) => path.endsWith(".excalidraw")).sort());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [sdk, threadId]);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    if (selected) localStorage.setItem(`${SELECTED_KEY}:${threadId}`, selected);
  }, [selected, threadId]);

  const current = selected && boards?.includes(selected) ? selected : (boards?.[0] ?? null);

  // window.prompt() does nothing in Electron, so the name is typed inline.
  const [newName, setNewName] = useState<string | null>(null);

  const create = async () => {
    if (!workspace || newName === null) return;
    const relative = `boards/${slug(newName)}.excalidraw`;
    if (boards?.includes(relative)) {
      setNewName(null);
      setSelected(relative);
      return;
    }
    const location: BoardLocation = { hostId: workspace.hostId, path: `${workspace.path}/${relative}`, rootPath: workspace.path };
    try {
      const saved = await writeBoard(sdk, location, EMPTY_BOARD, null);
      if (saved.outcome === "conflict") throw new Error(`${relative} already exists.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    setNewName(null);
    setSelected(relative);
    await refresh();
  };

  const location: BoardLocation | null =
    workspace && current ? { hostId: workspace.hostId, path: `${workspace.path}/${current}`, rootPath: workspace.path } : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-2 py-1.5 text-sm">
        <select
          className="min-w-0 flex-1 truncate rounded border bg-background px-1.5 py-1"
          value={current ?? ""}
          onChange={(event) => setSelected(event.target.value)}
          disabled={!boards || boards.length === 0}
        >
          {boards && boards.length === 0 ? <option value="">No boards yet</option> : null}
          {boards?.map((path) => (
            <option key={path} value={path}>
              {path}
            </option>
          ))}
        </select>
        {newName === null ? (
          <button type="button" className="rounded border px-2 py-1 hover:bg-accent" onClick={() => setNewName("board")} disabled={!workspace}>
            New board
          </button>
        ) : (
          <form
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            <input
              autoFocus
              className="w-32 rounded border bg-background px-1.5 py-1"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              onFocus={(event) => event.target.select()}
              onKeyDown={(event) => {
                if (event.key === "Escape") setNewName(null);
              }}
              placeholder="Board name"
            />
            <button type="submit" className="rounded border px-2 py-1 hover:bg-accent" disabled={!newName.trim()}>
              Create
            </button>
            <button type="button" className="rounded px-1.5 py-1 text-muted-foreground hover:bg-accent" onClick={() => setNewName(null)}>
              ✕
            </button>
          </form>
        )}
      </div>
      {error ? <p className="p-3 text-sm text-destructive">{error}</p> : null}
      <div className="min-h-0 flex-1">
        {location ? (
          <BoardEditor key={location.path} location={location} />
        ) : boards ? (
          <p className="p-4 text-sm text-muted-foreground">No .excalidraw files in this workspace. Press “New board”.</p>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">Loading…</p>
        )}
      </div>
    </div>
  );
}
