import { useState } from "react";
import { UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import { useOpenThread } from "./thread-panel.js";
import type { DelegationRpcContract } from "../../delegate/contract.js";
import type {
  Preset,
  TaskPullRequest,
  TaskThread,
} from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import {
  PR_STATE_META,
  THREAD_STATUS_META,
  formatRelativeTime,
  isActiveThread,
} from "./meta.js";
import { PresetDialog, savePresetDraft } from "../manage/preset-dialog.js";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/ui/confirm-delete-dialog";
import { useTasksRpc } from "../../shell/data.js";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

function ThreadPullRequestPill({
  pullRequest,
  unavailable,
}: {
  pullRequest: TaskPullRequest | undefined;
  unavailable: boolean;
}) {
  if (pullRequest) {
    const meta = PR_STATE_META[pullRequest.state];
    return (
      <UrlLink
        href={pullRequest.url}
        target="_blank"
        rel="noopener noreferrer"
        title={`${pullRequest.title} (${meta.label})`}
        aria-label={`Pull request #${pullRequest.number}: ${pullRequest.title} (${meta.label})`}
        className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-xs font-medium shadow-2xs hover:border-input"
      >
        <Icon name={meta.icon} className={cn("size-3", meta.textClassName)} />#
        {pullRequest.number}
      </UrlLink>
    );
  }
  if (unavailable) {
    return (
      <span
        title="Couldn't check this thread's pull request"
        className="shrink-0 text-xs text-muted-foreground"
      >
        PR unavailable
      </span>
    );
  }
  return null;
}

function ThreadCard({
  thread,
  pullRequest,
  pullRequestUnavailable,
  busy,
  onDetach,
}: {
  thread: TaskThread;
  pullRequest: TaskPullRequest | undefined;
  pullRequestUnavailable: boolean;
  busy: boolean;
  onDetach: () => void;
}) {
  const openThread = useOpenThread();
  const meta = THREAD_STATUS_META[thread.liveStatus];
  return (
    <div className="mb-2 flex items-center gap-3 rounded-md border border-border bg-card px-3 py-2 shadow-2xs">
      <span
        className={cn(
          "flex shrink-0 items-center gap-1.5 text-xs font-medium",
          meta.textClassName,
        )}
      >
        <span
          aria-hidden
          className={cn("size-1.5 rounded-full", meta.dotClassName)}
        />
        {meta.label}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{thread.title}</div>
        <div className="text-xs text-muted-foreground">
          {thread.presetName} · attached {formatRelativeTime(thread.attachedAt)}
        </div>
      </div>
      <ThreadPullRequestPill
        pullRequest={pullRequest}
        unavailable={pullRequestUnavailable}
      />
      <button
        type="button"
        className="flex shrink-0 items-center gap-1 text-xs font-medium underline decoration-input underline-offset-2 hover:decoration-current"
        onClick={() => openThread(thread.threadId)}
      >
        Open thread
        <Icon name="ArrowUpRight" className="size-3" />
      </button>
      <button
        type="button"
        aria-label={`Detach ${thread.title}`}
        title="Detach from task"
        disabled={busy}
        className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-70"
        onClick={onDetach}
      >
        <Icon name="X" className="size-3" />
      </button>
    </div>
  );
}

const LAST_PRESET_STORAGE_KEY = "bb-tasks:last-dispatch-preset";

function loadLastPresetId(): string | null {
  try {
    return window.localStorage.getItem(LAST_PRESET_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeLastPresetId(presetId: string): void {
  try {
    window.localStorage.setItem(LAST_PRESET_STORAGE_KEY, presetId);
  } catch {}
}

function defaultPreset(
  presets: readonly Preset[] | undefined,
  lastPresetId: string | null,
): Preset | undefined {
  return (
    presets?.find((preset) => preset.id === lastPresetId) ??
    (presets
      ? [...presets].sort((a, b) => a.name.localeCompare(b.name))[0]
      : undefined)
  );
}

export function findCoreThread(
  threads: readonly TaskThread[],
): TaskThread | undefined {
  return threads.find(
    (thread) => thread.role === "core" && thread.liveStatus !== "completed",
  );
}

interface PresetMenuItemsProps {
  label: string;
  presets: readonly Preset[] | undefined;
  current: Preset | undefined;
  onPick: (preset: Preset) => void;
  onEdit: () => void;
}

function PresetMenuItems({
  label,
  presets,
  current,
  onPick,
  onEdit,
}: PresetMenuItemsProps) {
  return (
    <>
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      {(presets ?? []).map((preset) => (
        <DropdownMenuItem key={preset.id} onSelect={() => onPick(preset)}>
          <span className="min-w-0 flex-1 truncate">{preset.name}</span>
          <span className="text-xs text-muted-foreground">
            {preset.modelId}
          </span>
          {preset.id === current?.id ? (
            <Icon name="Check" className="size-3.5" />
          ) : null}
        </DropdownMenuItem>
      ))}
      {current ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onEdit}>
            <Icon name="Edit" className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">Edit presets…</span>
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}

// One editor for every preset: it opens on the given preset and its picker
// switches to any other.
function EditPresetsDialog({
  editing,
  presets,
  onClose,
}: {
  editing: { key: number; preset: Preset } | null;
  presets: readonly Preset[] | undefined;
  onClose: () => void;
}) {
  const tasksRpc = useTasksRpc();
  if (!editing) return null;
  return (
    <PresetDialog
      key={editing.key}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      editing={editing.preset}
      choices={presets ?? [editing.preset]}
      onSave={(draft, preset) => savePresetDraft(tasksRpc, preset, draft)}
    />
  );
}

interface CoreThreadControlProps {
  taskId: string;
  threads: readonly TaskThread[];
  presets: Preset[] | undefined;
  onError: (message: string) => void;
  className?: string;
}

// The core thread is hidden from the project sidebar, so this control is its
// entry point: it opens the thread, or starts one with a chosen preset, which
// also sets its machine and workspace.
export function CoreThreadControl({
  taskId,
  threads,
  presets,
  onError,
  className,
}: CoreThreadControlProps) {
  const rpc = useRpc<DelegationRpcContract>();
  const openThread = useOpenThread();
  const [starting, setStarting] = useState(false);
  const [lastPresetId, setLastPresetId] = useState(loadLastPresetId);
  const [editing, setEditing] = useState<{
    key: number;
    preset: Preset;
  } | null>(null);
  const core = findCoreThread(threads);

  if (core) {
    const meta = THREAD_STATUS_META[core.liveStatus];
    return (
      <button
        type="button"
        title={core.title}
        className={cn(
          "flex min-w-0 items-center gap-1.5 text-left text-sm",
          className,
        )}
        onClick={() => openThread(core.threadId)}
      >
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 rounded-full", meta.dotClassName)}
        />
        <span className="min-w-0 flex-1 truncate">Core thread</span>
        <span className={cn("shrink-0 text-xs", meta.textClassName)}>
          {meta.label}
        </span>
        <Icon name="ArrowUpRight" className="size-3 shrink-0" />
      </button>
    );
  }

  const current = defaultPreset(presets, lastPresetId);
  const start = async (preset: Preset) => {
    setLastPresetId(preset.id);
    storeLastPresetId(preset.id);
    setStarting(true);
    try {
      const result = await rpc.call("startCoreThread", {
        taskId,
        presetId: preset.id,
      });
      openThread(result.threadId);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setStarting(false);
    }
  };

  return (
    <>
      <div className={cn("flex min-w-0", className)}>
        <Button
          size="sm"
          variant="outline"
          disabled={starting || !current}
          className="h-7 min-w-0 flex-1 gap-1.5 rounded-r-none"
          onClick={() => {
            if (current) void start(current);
          }}
        >
          <Icon name="Bot" className="size-3.5 shrink-0" />
          <span className="truncate">
            {starting ? "Starting…" : "Start core thread"}
          </span>
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={starting || !current}>
            <Button
              size="sm"
              variant="outline"
              aria-label="Choose core thread preset"
              className="h-7 shrink-0 rounded-l-none border-l-0 px-1"
            >
              <Icon name="ChevronDown" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <PresetMenuItems
              label="Start core thread with preset"
              presets={presets}
              current={current}
              onPick={(preset) => void start(preset)}
              onEdit={() => {
                if (current) setEditing({ key: Date.now(), preset: current });
              }}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <EditPresetsDialog
        editing={editing}
        presets={presets}
        onClose={() => setEditing(null)}
      />
    </>
  );
}

interface DispatchControlProps {
  taskId: string;
  presets: Preset[] | undefined;
  onError: (message: string) => void;
  align?: "start" | "end";
  className?: string;
}

export function DispatchControl({
  taskId,
  presets,
  onError,
  align = "end",
  className,
}: DispatchControlProps) {
  const rpc = useRpc<DelegationRpcContract>();
  const tasksRpc = useTasksRpc();
  const [dispatching, setDispatching] = useState(false);
  const [lastPresetId, setLastPresetId] = useState(loadLastPresetId);
  const [createDialogKey, setCreateDialogKey] = useState<number | null>(null);
  const [editing, setEditing] = useState<{
    key: number;
    preset: Preset;
  } | null>(null);

  const dispatch = async (presetId: string) => {
    setDispatching(true);
    try {
      await rpc.call("delegate", { taskId, presetId });
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setDispatching(false);
    }
  };

  const pickPreset = (preset: Preset) => {
    setLastPresetId(preset.id);
    storeLastPresetId(preset.id);
    void dispatch(preset.id);
  };

  const primarySegment =
    "bg-primary text-primary-foreground hover:bg-primary/90";

  if (presets !== undefined && presets.length === 0) {
    return (
      <>
        <Button
          size="sm"
          className={cn("h-7 gap-1.5", primarySegment, className)}
          onClick={() => setCreateDialogKey(Date.now())}
        >
          <Icon name="Plus" className="size-3.5 shrink-0" />
          Add a preset…
        </Button>
        {createDialogKey !== null ? (
          <PresetDialog
            key={createDialogKey}
            open
            onOpenChange={(open) => {
              if (!open) setCreateDialogKey(null);
            }}
            editing={null}
            onSave={(draft) => savePresetDraft(tasksRpc, null, draft)}
          />
        ) : null}
      </>
    );
  }

  const current = defaultPreset(presets, lastPresetId);

  return (
    <>
      <div className={cn("flex min-w-0", className)}>
        <Button
          size="sm"
          disabled={dispatching || !current}
          className={cn(
            "h-7 min-w-0 flex-1 gap-1.5 rounded-r-none",
            primarySegment,
          )}
          onClick={() => {
            if (current) pickPreset(current);
          }}
        >
          <span className="truncate">
            {dispatching ? "Dispatching…" : (current?.name ?? "Dispatch")}
          </span>
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={dispatching || !current}>
            <Button
              size="sm"
              aria-label="Choose dispatch preset"
              className={cn(
                "h-7 shrink-0 rounded-l-none border-l border-primary-foreground/25 px-1",
                primarySegment,
              )}
            >
              <Icon name="ChevronDown" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align={align}>
            <PresetMenuItems
              label="Dispatch with preset"
              presets={presets}
              current={current}
              onPick={pickPreset}
              onEdit={() => {
                if (current) setEditing({ key: Date.now(), preset: current });
              }}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <EditPresetsDialog
        editing={editing}
        presets={presets}
        onClose={() => setEditing(null)}
      />
    </>
  );
}

interface ThreadsSectionProps {
  threads: TaskThread[];
  pullRequests: TaskPullRequest[] | undefined;
  unavailableThreadIds: string[];
  onDetach: (thread: TaskThread) => Promise<void>;
  onError: (message: string) => void;
}

export function ThreadsSection({
  threads,
  pullRequests,
  unavailableThreadIds,
  onDetach,
  onError,
}: ThreadsSectionProps) {
  const [confirm, setConfirm] = useState<TaskThread | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());

  const performDetach = async (thread: TaskThread) => {
    setPending((current) => new Set(current).add(thread.id));
    try {
      await onDetach(thread);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(thread.id);
        return next;
      });
    }
  };

  const activeCount = threads.filter(isActiveThread).length;
  const pullRequestByThread = new Map<string, TaskPullRequest>();
  for (const pullRequest of pullRequests ?? []) {
    for (const threadId of pullRequest.threadIds) {
      pullRequestByThread.set(threadId, pullRequest);
    }
  }
  const unavailable = new Set(unavailableThreadIds);

  return (
    <section>
      <div className="mb-2 flex items-center gap-2 pt-1.5 text-xs font-semibold text-muted-foreground">
        Agent threads
        {activeCount > 0 ? (
          <span className="font-normal">{activeCount} working now</span>
        ) : null}
      </div>
      {threads.map((thread) => (
        <ThreadCard
          key={thread.id}
          thread={thread}
          pullRequest={pullRequestByThread.get(thread.threadId)}
          pullRequestUnavailable={unavailable.has(thread.threadId)}
          busy={pending.has(thread.id)}
          onDetach={() => setConfirm(thread)}
        />
      ))}
      <ConfirmDeleteDialog
        className="max-w-sm"
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        {confirm ? (
          <ConfirmDeleteDialogContent
            title="Detach thread?"
            description={`"${confirm.title}" will no longer be listed on this task. The thread itself is not deleted; re-attach it with bb tasks attach.`}
            confirmLabel="Detach"
            pending={false}
            size="sm"
            onCancel={() => setConfirm(null)}
            onConfirm={() => {
              setConfirm(null);
              void performDetach(confirm);
            }}
          />
        ) : null}
      </ConfirmDeleteDialog>
    </section>
  );
}
