// fileOpener for .excalidraw files: the board, or bb's preview when the file
// cannot be written (thread storage).
import { useEffect, useState } from "react";
import { useSdk, type PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";
import { resolveBoard, type BoardLocation } from "@/lib/board-file";
import { BoardEditor } from "./board-editor";

export function BoardOpener({ path, source, Original }: PluginFileOpenerProps) {
  const sdk = useSdk();
  const [state, setState] = useState<{ location: BoardLocation | null } | { error: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    resolveBoard(sdk, path, source)
      .then((location) => !cancelled && setState({ location }))
      .catch((error: unknown) => !cancelled && setState({ error: error instanceof Error ? error.message : String(error) }));
    return () => {
      cancelled = true;
    };
    // `source` is a fresh object per render; depend on its fields.
  }, [sdk, path, source.kind, source.environmentId, source.threadId, source.projectId]);

  if (!state) return <p className="p-4 text-sm text-muted-foreground">Loading board…</p>;
  if ("error" in state) return <p className="p-4 text-sm text-destructive">Cannot open the board: {state.error}</p>;
  if (!state.location) return <Original />;
  return <BoardEditor location={state.location} />;
}
