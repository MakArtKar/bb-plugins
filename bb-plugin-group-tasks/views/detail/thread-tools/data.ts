import { useCallback, useEffect, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { errorMessage } from "../../../shared/errors.js";

export interface Polled<T> {
  data: T | undefined;
  error: string | null;
  refresh: () => void;
}

// Loads a value, reloads it every `intervalMs` (0 = never) and on refresh.
// A failed reload keeps the last value and reports the error.
export function usePolled<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  intervalMs = 0,
): Polled<T> {
  const [state, setState] = useState<{ data?: T; error: string | null }>({
    error: null,
  });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const controller = new AbortController();
    loadRef
      .current(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ data, error: null });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState((previous) => ({ ...previous, error: errorMessage(error) }));
        }
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  useEffect(() => {
    if (intervalMs <= 0) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);

  const refresh = useCallback(() => setTick((value) => value + 1), []);
  return { data: state.data, error: state.error, refresh };
}

type Sdk = ReturnType<typeof useSdk>;
export type ThreadRecord = Awaited<ReturnType<Sdk["threads"]["get"]>>;
export type EnvironmentRecord = Awaited<ReturnType<Sdk["environments"]["get"]>>;

export interface ThreadContext {
  thread: ThreadRecord;
  environment: EnvironmentRecord | null;
}

// The thread and the environment it runs in; Info, Changes, Terminal, and
// Browser all start from these.
export function useThreadContext(threadId: string): Polled<ThreadContext> {
  const sdk = useSdk();
  return usePolled(
    async (signal) => {
      const thread = await sdk.threads.get({ threadId, signal });
      const environment = thread.environmentId
        ? await sdk.environments.get({
            environmentId: thread.environmentId,
            signal,
          })
        : null;
      return { thread, environment };
    },
    [sdk, threadId],
    30_000,
  );
}
