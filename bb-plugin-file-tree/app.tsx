// bb-plugin-file-tree — adds two entries to the thread right panel's new-tab
// Actions list:
// - "Files": the thread environment's file tree, loaded lazily; a click opens
//   the file in BB's preview.
// - "Review": git diffs of the workspace or one of its submodules (all
//   changes, committed, uncommitted, one commit, or the last agent turn —
//   "Last step"; see server.ts for how its snapshots are taken), with
//   per-file approval and line comments. The action id stays "changes" so
//   tabs opened before the rename keep working.
// An invisible composer action delivers Review comments into the thread's
// message box (see src/view/comments.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  useComposer,
  useRealtime,
  useRpc,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { appendToDraft, FilesView, listenReviewComments, ReviewView, type FileTreeChangesClient } from "./src/view";

function FilesPanel({ threadId }: PluginThreadPanelProps) {
  return <FilesView threadId={threadId} />;
}

function ReviewPanel({ threadId }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [revision, setRevision] = useState(0);
  useRealtime("last-step-changed", (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) {
      setRevision((value) => value + 1);
    }
  });
  const call = useCallback<FileTreeChangesClient["changes"]>((input) => rpc.call("changes", input), [rpc]);
  const client = useMemo<FileTreeChangesClient>(() => ({ changes: call }), [call]);
  return <ReviewView threadId={threadId} client={client} revision={revision} />;
}

/** Renders nothing; appends Review comments of its thread to the draft. */
function ReviewCommentInbox() {
  const composer = useComposer();
  const composerRef = useRef(composer);
  composerRef.current = composer;
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  useEffect(() => {
    if (!threadId) return;
    return listenReviewComments(threadId, (text) => {
      composerRef.current.updateText((draft) => appendToDraft(draft, text));
      composerRef.current.focus();
    });
  }, [threadId]);
  return null;
}

export default definePluginApp((app) => {
  app.slots.threadPanelAction({
    id: "changes",
    title: "Review",
    layout: "flush",
    component: ReviewPanel,
  });
  app.slots.threadPanelAction({
    id: "files",
    title: "Files",
    layout: "flush",
    component: FilesPanel,
  });
  app.composer.customize({
    id: "review-comments",
    scopes: ["thread"],
    actions: [{ id: "review-comment-inbox", component: ReviewCommentInbox }],
  });
});
