import type { ReactNode } from "react";
import { ThreadTitle, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Icon, type IconName } from "@/components/ui/icon";
import { usePolled, type ThreadContext } from "./data.js";

function Row({
  icon,
  label,
  children,
}: {
  icon: IconName;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-3 py-1.5 text-sm">
      <div className="flex w-32 shrink-0 items-center gap-2 text-muted-foreground">
        <Icon name={icon} className="size-4 shrink-0" />
        {label}
      </div>
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  return (
    <button
      type="button"
      aria-label={`Copy ${label}`}
      title="Copy"
      className="ml-1 inline-flex rounded p-0.5 align-middle text-muted-foreground hover:bg-state-hover hover:text-foreground"
      onClick={() => void navigator.clipboard?.writeText(value)}
    >
      <Icon name="Copy" className="size-3.5" />
    </button>
  );
}

function environmentLabel(context: ThreadContext): string {
  const environment = context.environment;
  if (!environment) return "None";
  if (environment.name) return environment.name;
  return environment.isWorktree ? "Worktree" : "Local";
}

function GitStatus({ environmentId }: { environmentId: string }) {
  const sdk = useSdk();
  const status = usePolled(
    (signal) => sdk.environments.status({ environmentId, signal }),
    [sdk, environmentId],
    10_000,
  );
  if (status.data === undefined) {
    return (
      <span className="text-muted-foreground">
        {status.error ?? "Loading…"}
      </span>
    );
  }
  if (status.data.outcome !== "available") {
    return <span className="text-muted-foreground">Not a git workspace</span>;
  }
  const { workingTree, mergeBase } = status.data.workspace;
  const local = workingTree.files.length;
  const ahead = mergeBase?.aheadCount ?? 0;
  const behind = mergeBase?.behindCount ?? 0;
  if (local === 0 && ahead === 0 && behind === 0) {
    return (
      <span>
        <span className="font-medium">Up to date</span>{" "}
        <span className="text-muted-foreground">
          No local changes
          {mergeBase ? ` relative to ${mergeBase.mergeBaseBranch}` : ""}.
        </span>
      </span>
    );
  }
  const parts = [
    local > 0 ? `${local} changed file${local === 1 ? "" : "s"}` : null,
    ahead > 0 ? `${ahead} ahead` : null,
    behind > 0 ? `${behind} behind` : null,
  ].filter(Boolean);
  return <span className="font-medium">{parts.join(" · ")}</span>;
}

export function ThreadInfo({ context }: { context: ThreadContext }) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const { thread, environment } = context;
  const project = usePolled(
    (signal) => sdk.projects.get({ projectId: thread.projectId, signal }),
    [sdk, thread.projectId],
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
      <Row icon="User" label="Parent">
        {thread.parentThreadId ? (
          <button
            type="button"
            className="truncate text-left hover:underline"
            onClick={() => navigate.toThread(thread.parentThreadId!)}
          >
            <ThreadTitle threadId={thread.parentThreadId} />
          </button>
        ) : (
          "None"
        )}
      </Row>
      <Row icon="Folder" label="Project">
        {project.data?.name ?? "…"}
      </Row>
      <Row icon="FolderGit" label="Environment">
        {environmentLabel(context)}
      </Row>
      {environment?.path ? (
        <Row icon="FolderOpen" label="Directory">
          <span className="font-mono text-xs">{environment.path}</span>
          <CopyButton value={environment.path} label="directory" />
        </Row>
      ) : null}
      {environment?.branchName ? (
        <Row icon="GitBranch" label="Branch">
          <span className="font-mono text-xs">{environment.branchName}</span>
          <CopyButton value={environment.branchName} label="branch" />
        </Row>
      ) : null}
      {environment?.mergeBaseBranch ? (
        <Row icon="GitMerge" label="Merge base">
          <span className="font-mono text-xs">
            {environment.mergeBaseBranch}
          </span>
        </Row>
      ) : null}
      {environment?.isGitRepo ? (
        <Row icon="GitCompare" label="Git status">
          <GitStatus environmentId={environment.id} />
        </Row>
      ) : null}
    </div>
  );
}
