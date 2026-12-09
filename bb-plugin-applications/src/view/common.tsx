// Shared pieces of the Applications UI: data hooks, stage colours, small
// components. The server's "applications-changed" signal refreshes every view.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract, Snapshot, ThreadView } from "../../server";
import { STAGE_LABEL, type Stage } from "../model";
import { cn } from "@/lib/utils";

export const CHANGED = "applications-changed";
export const PAGE_PATH = "applications";
export const MD_OPENER = "md-comments";

export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function useSnapshot() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    rpc.call("snapshot", {}).then(
      (result) => {
        setSnapshot(result);
        setError(null);
      },
      (cause) => setError(errorText(cause)),
    );
  }, [rpc]);
  useEffect(() => refetch(), [refetch]);
  useRealtime(CHANGED, () => refetch());
  useEffect(() => {
    const timer = setInterval(refetch, 10 * 60_000);
    return () => clearInterval(timer);
  }, [refetch]);
  return { snapshot, error, setError, rpc };
}

export function useThreadView(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [view, setView] = useState<ThreadView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    rpc.call("forThread", { threadId }).then(
      (result) => {
        setView(result);
        setError(null);
      },
      (cause) => setError(errorText(cause)),
    );
  }, [rpc, threadId]);
  useEffect(() => refetch(), [refetch]);
  useRealtime(CHANGED, () => refetch());
  // Files change while the agent works.
  useEffect(() => {
    const timer = setInterval(refetch, 15_000);
    return () => clearInterval(timer);
  }, [refetch]);
  return { view, error, setError, rpc, refetch };
}

// Categorical slots, one per stage; the label carries the meaning.
export const PALETTE_CSS = `
.ap-root{--ap-idea:color-mix(in srgb,currentColor 45%,transparent);--ap-preparing:#2a78d6;--ap-submitted:#6250d6;--ap-interview:#eda100;--ap-offer:#1baf7a;--ap-rejected:#e34948;--ap-withdrawn:color-mix(in srgb,currentColor 30%,transparent)}
.dark .ap-root,[data-theme="dark"] .ap-root{--ap-preparing:#3987e5;--ap-submitted:#9085e9;--ap-interview:#c98500;--ap-offer:#199e70;--ap-rejected:#e66767}
`;

export const stageColor = (stage: Stage) => `var(--ap-${stage})`;

export function StageDot({ stage }: { stage: Stage }) {
  return <span aria-hidden className="inline-block size-2 shrink-0 rounded-full" style={{ background: stageColor(stage) }} />;
}

export function StageBadge({ stage }: { stage: Stage }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs">
      <StageDot stage={stage} />
      {STAGE_LABEL[stage]}
    </span>
  );
}

export function Bar({ done, total, className }: { done: number; total: number; className?: string }) {
  const share = total ? Math.round((done / total) * 100) : 0;
  return (
    <span className={cn("inline-flex items-center gap-2", className)} title={`${done} из ${total} шагов`}>
      <span className="relative h-1.5 w-16 overflow-hidden rounded-full bg-muted">
        <span className="absolute inset-y-0 left-0 rounded-full bg-foreground/70" style={{ width: `${share}%` }} />
      </span>
      <span className="text-xs tabular-nums text-muted-foreground">
        {done}/{total}
      </span>
    </span>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-10 text-center text-sm text-muted-foreground">{children}</div>;
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-5">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
        <span className="flex-1" />
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs",
        active ? "border-foreground bg-foreground text-background" : "border-border text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

export const selectClass = "h-8 rounded-md border border-input bg-transparent px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
export const textareaClass = "w-full rounded-md border border-input bg-transparent px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export function deadlineTone(daysLeft: number | null): string {
  if (daysLeft === null) return "text-muted-foreground";
  if (daysLeft < 0) return "text-muted-foreground line-through";
  if (daysLeft <= 3) return "text-destructive font-medium";
  if (daysLeft <= 7) return "text-[var(--ap-interview)] font-medium";
  return "";
}

export function ago(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "только что";
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.round(hours / 24)} дн назад`;
}
