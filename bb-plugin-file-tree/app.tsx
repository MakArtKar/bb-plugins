// bb-plugin-file-tree — adds two entries to the thread right panel's new-tab
// Actions list:
// - "Files": the thread environment's file tree, loaded lazily; a click opens
//   the file in BB's preview.
// - "Changes": git diffs of the workspace or one of its submodules: all
//   changes, committed, uncommitted, one commit, or the last agent turn
//   ("Last step"; see server.ts for how its snapshots are taken).
import { useCallback, useMemo, useState } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { ChangesView, FilesView, type FileTreeChangesClient } from "./src/view";

function FilesPanel({ threadId }: PluginThreadPanelProps) {
  return <FilesView threadId={threadId} />;
}

function ChangesPanel({ threadId }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [revision, setRevision] = useState(0);
  useRealtime("last-step-changed", (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) {
      setRevision((value) => value + 1);
    }
  });
  const call = useCallback<FileTreeChangesClient["changes"]>((input) => rpc.call("changes", input), [rpc]);
  const client = useMemo<FileTreeChangesClient>(() => ({ changes: call }), [call]);
  return <ChangesView threadId={threadId} client={client} revision={revision} />;
}

export default definePluginApp((app) => {
  app.slots.threadPanelAction({
    id: "changes",
    title: "Changes",
    layout: "flush",
    component: ChangesPanel,
  });
  app.slots.threadPanelAction({
    id: "files",
    title: "Files",
    layout: "flush",
    component: FilesPanel,
  });
});
