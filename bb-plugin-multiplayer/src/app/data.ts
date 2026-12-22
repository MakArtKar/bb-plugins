// Data from the plugin's server half, kept current by its realtime signal.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import { CHANGED_CHANNEL, type authorsSchema, type rpcContract, type statusSchema, type teamStatusSchema, type threadInfoSchema } from "../shared/rpc.ts";

export type TeamStatus = z.infer<typeof teamStatusSchema>;
export type Status = z.infer<typeof statusSchema>;
export type ThreadInfo = z.infer<typeof threadInfoSchema>;
export type Authors = z.infer<typeof authorsSchema>;
export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

export const useMultiplayerRpc = (): Rpc => useRpc<typeof rpcContract>();

/** One value per thread, shared by every component that shows it. */
class ThreadValues<T> {
  private readonly values = new Map<string, T>();
  private readonly loading = new Map<string, boolean>();
  private readonly listeners = new Set<() => void>();
  private readonly load: (rpc: Rpc, threadId: string) => Promise<T>;

  constructor(load: (rpc: Rpc, threadId: string) => Promise<T>) {
    this.load = load;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get(threadId: string): T | null {
    return this.values.get(threadId) ?? null;
  }

  set(threadId: string, value: T): void {
    if (JSON.stringify(this.values.get(threadId)) === JSON.stringify(value)) return;
    this.values.set(threadId, value);
    for (const listener of this.listeners) listener();
  }

  /** Reads the value again; calls while one read runs end in one more read. */
  refresh(rpc: Rpc, threadId: string): void {
    if (this.loading.has(threadId)) {
      this.loading.set(threadId, true);
      return;
    }
    this.loading.set(threadId, false);
    this.load(rpc, threadId)
      .then((value) => this.set(threadId, value))
      .catch(() => undefined)
      .finally(() => {
        const again = this.loading.get(threadId) === true;
        this.loading.delete(threadId);
        if (again) this.refresh(rpc, threadId);
      });
  }
}

const infos = new ThreadValues<ThreadInfo>((rpc, threadId) => rpc.call("thread", { threadId }));
const authors = new ThreadValues<Authors>((rpc, threadId) => rpc.call("authors", { threadId }));

function useThreadValue<T>(values: ThreadValues<T>, threadId: string | null): T | null {
  const rpc = useMultiplayerRpc();
  const refresh = useCallback(() => {
    if (threadId !== null) values.refresh(rpc, threadId);
  }, [rpc, threadId, values]);
  useEffect(() => {
    if (threadId !== null && values.get(threadId) === null) refresh();
  }, [refresh, threadId, values]);
  useRealtime(CHANGED_CHANNEL, refresh);
  return useSyncExternalStore(values.subscribe, () => (threadId === null ? null : values.get(threadId)));
}

export const useThreadInfo = (threadId: string | null): ThreadInfo | null => useThreadValue(infos, threadId);
export const setThreadInfo = (threadId: string, info: ThreadInfo): void => infos.set(threadId, info);

/** Who wrote this message, or whose agent did; null when the thread shows no names. */
export function useAuthor(threadId: string, turnId: string | null, messageSeq: number, isMessageNew: boolean): string | null {
  const rpc = useMultiplayerRpc();
  const known = useThreadValue(authors, threadId);
  // A turn that came after the last read may be the first by another person.
  useEffect(() => {
    if (isMessageNew) authors.refresh(rpc, threadId);
  }, [isMessageNew, messageSeq, rpc, threadId, turnId]);
  if (known === null || !known.labelled) return null;
  return known.messages[String(messageSeq)] ?? (turnId === null ? undefined : known.turns[turnId]) ?? known.fallback;
}

export function useTeams(): { status: Status | null; refresh: () => void } {
  const rpc = useMultiplayerRpc();
  const [status, setStatus] = useState<Status | null>(null);
  const refresh = useCallback(() => {
    rpc.call("status").then(setStatus, () => undefined);
  }, [rpc]);
  useEffect(refresh, [refresh]);
  useRealtime(CHANGED_CHANNEL, refresh);
  return { status, refresh };
}
