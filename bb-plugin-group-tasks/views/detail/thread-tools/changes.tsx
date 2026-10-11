import { useState } from "react";
import { experimental_Diff as Diff, useSdk } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { errorMessage } from "../../../shared/errors.js";
import { usePolled, type EnvironmentRecord } from "./data.js";

type Scope = "uncommitted" | "all";

interface ChangedFile {
  path: string;
  previousPath: string | null;
  changeKind: string;
  additions: number;
  deletions: number;
  binary: boolean;
  loadMode: "auto" | "on_demand" | "too_large";
}

const CHANGE_LETTER: Record<string, string> = {
  added: "A",
  copied: "C",
  deleted: "D",
  modified: "M",
  renamed: "R",
  type_changed: "T",
};

function FileDiff({
  environmentId,
  file,
  scope,
  mergeBaseBranch,
  initialPatch,
}: {
  environmentId: string;
  file: ChangedFile;
  scope: Scope;
  mergeBaseBranch: string | null;
  initialPatch: string | undefined;
}) {
  const sdk = useSdk();
  const [open, setOpen] = useState(initialPatch !== undefined);
  const patch = usePolled(
    async (signal) => {
      if (!open) return undefined;
      if (initialPatch !== undefined) return initialPatch;
      const result = await sdk.environments.diffPatch({
        environmentId,
        paths: [file.path],
        target:
          scope === "all" && mergeBaseBranch
            ? { type: "all", mergeBaseBranch }
            : { type: "uncommitted" },
        signal,
      });
      if (result.outcome !== "available") return "";
      return result.patches[0]?.patch ?? "";
    },
    [sdk, environmentId, file.path, scope, mergeBaseBranch, initialPatch, open],
  );
  return (
    <div className="border-b border-border">
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-state-hover"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          className="size-3 shrink-0 text-muted-foreground"
        />
        <span className="w-3 shrink-0 font-mono text-muted-foreground">
          {CHANGE_LETTER[file.changeKind] ?? "?"}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
        <span className="shrink-0 font-mono text-green-600">
          +{file.additions}
        </span>
        <span className="shrink-0 font-mono text-red-600">
          −{file.deletions}
        </span>
      </button>
      {open ? (
        file.binary || file.loadMode === "too_large" ? (
          <p className="px-3 pb-2 text-xs text-muted-foreground">
            {file.binary ? "Binary file." : "Too large to show."}
          </p>
        ) : patch.data === undefined ? (
          <p className="px-3 pb-2 text-xs text-muted-foreground">
            {patch.error ?? "Loading diff…"}
          </p>
        ) : patch.data ? (
          <Diff patch={patch.data} path={file.path} className="text-xs" />
        ) : (
          <p className="px-3 pb-2 text-xs text-muted-foreground">No diff.</p>
        )
      ) : null}
    </div>
  );
}

export function ThreadChanges({
  environment,
}: {
  environment: EnvironmentRecord | null;
}) {
  const sdk = useSdk();
  const mergeBaseBranch = environment?.mergeBaseBranch ?? null;
  const [scope, setScope] = useState<Scope>("uncommitted");
  const [committing, setCommitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const environmentId = environment?.id ?? null;
  const diff = usePolled(
    async (signal) => {
      if (!environmentId) return null;
      return sdk.environments.diffFiles(
        scope === "all" && mergeBaseBranch
          ? { environmentId, target: "all", mergeBaseBranch, signal }
          : { environmentId, target: "uncommitted", signal },
      );
    },
    [sdk, environmentId, scope, mergeBaseBranch],
    10_000,
  );

  if (!environment || !environment.isGitRepo) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        This thread has no git workspace.
      </p>
    );
  }

  const commit = async () => {
    setCommitting(true);
    setNotice(null);
    try {
      const result = await sdk.environments.commit({
        environmentId: environment.id,
      });
      setNotice(`Committed ${result.commitSubject}`);
      diff.refresh();
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setCommitting(false);
    }
  };

  const result = diff.data;
  const files: ChangedFile[] =
    result && result.outcome === "available" ? result.files : [];
  const patches = new Map(
    result && result.outcome === "available"
      ? result.initialPatches.map((entry) => [entry.path, entry.patch])
      : [],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-xs">
        <div className="flex rounded-md bg-secondary p-0.5">
          {(
            [
              ["uncommitted", "Uncommitted"],
              ["all", mergeBaseBranch ? `All vs ${mergeBaseBranch}` : null],
            ] as const
          ).map(([value, label]) =>
            label ? (
              <button
                key={value}
                type="button"
                aria-pressed={scope === value}
                className={cn(
                  "rounded px-2 py-0.5",
                  scope === value
                    ? "bg-card font-medium shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setScope(value)}
              >
                {label}
              </button>
            ) : null,
          )}
        </div>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {result && result.outcome === "available" ? result.shortstat : ""}
        </span>
        <button
          type="button"
          aria-label="Refresh changes"
          title="Refresh"
          className="rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={diff.refresh}
        >
          <Icon name="RotateCcw" className="size-3.5" />
        </button>
        <button
          type="button"
          disabled={committing || files.length === 0 || scope !== "uncommitted"}
          className="rounded-md border border-border px-2 py-0.5 font-medium hover:bg-state-hover disabled:opacity-50"
          onClick={() => void commit()}
        >
          {committing ? "Committing…" : "Commit"}
        </button>
      </div>
      {notice ? (
        <p className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          {notice}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {result === undefined ? (
          <p className="p-4 text-sm text-muted-foreground">
            {diff.error ?? "Loading changes…"}
          </p>
        ) : result && result.outcome !== "available" ? (
          <p className="p-4 text-sm text-muted-foreground">
            {result.outcome === "not_applicable"
              ? result.message
              : result.failure.message}
          </p>
        ) : files.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">No changes.</p>
        ) : (
          files.map((file) => (
            <FileDiff
              key={`${scope}:${file.path}`}
              environmentId={environment.id}
              file={file}
              scope={scope}
              mergeBaseBranch={mergeBaseBranch}
              initialPatch={patches.get(file.path)}
            />
          ))
        )}
      </div>
    </div>
  );
}
