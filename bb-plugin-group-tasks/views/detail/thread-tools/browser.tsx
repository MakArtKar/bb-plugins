import { useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { errorMessage } from "../../../shared/errors.js";
import { usePolled } from "./data.js";

const CAPTURE_MS = 1_500;
const TABS_MS = 5_000;

interface BrowserScope {
  hostId: string;
  instanceId: string;
  generation: string;
  threadId: string;
}

function useBrowserScope(
  threadId: string,
  hostId: string | null,
): { scope: BrowserScope | null; error: string | null } {
  const sdk = useSdk();
  const instances = usePolled(
    async (signal) => {
      void signal;
      if (!hostId) return null;
      return sdk.experimental_desktopBrowsers.listInstances({ hostId });
    },
    [sdk, hostId],
    30_000,
  );
  const instance = instances.data?.instances[0];
  if (!hostId) return { scope: null, error: "This thread has no host." };
  if (instances.data && !instance) {
    return { scope: null, error: "No bb desktop browser on this host." };
  }
  return {
    scope: instance
      ? {
          hostId,
          instanceId: instance.instanceId,
          generation: instance.generation,
          threadId,
        }
      : null,
    error: instances.error,
  };
}

// The thread's browser tabs, the ones bb's own Browser panel shows. A plugin
// cannot embed a live tab, so this shows a screenshot that refreshes while
// visible; "Show in bb" brings the real tab up in bb's browser.
export function ThreadBrowser({
  threadId,
  hostId,
  tabId,
  onTabChange,
}: {
  threadId: string;
  hostId: string | null;
  tabId: string | null;
  onTabChange: (tabId: string | null) => void;
}) {
  const sdk = useSdk();
  const browsers = sdk.experimental_desktopBrowsers;
  const { scope, error: scopeError } = useBrowserScope(threadId, hostId);
  const [url, setUrl] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const tabs = usePolled(
    async () => (scope ? (await browsers.listTabs(scope)).tabs : null),
    [browsers, scope?.instanceId, scope?.generation, threadId],
    TABS_MS,
  );
  const current = tabs.data?.find((tab) => tab.tabId === tabId) ?? null;
  const capture = usePolled(
    async () =>
      scope && current
        ? browsers.captureTab({ ...scope, tabId: current.tabId })
        : null,
    [browsers, scope?.instanceId, current?.tabId],
    CAPTURE_MS,
  );

  if (!scope) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {scopeError ?? "Connecting to the browser…"}
      </p>
    );
  }

  const run = async (action: () => Promise<unknown>) => {
    setNotice(null);
    try {
      await action();
      tabs.refresh();
    } catch (error) {
      setNotice(errorMessage(error));
    }
  };

  const open = () => {
    const target = url.trim();
    if (!target) return;
    void run(async () => {
      const created = await browsers.createTab({
        ...scope,
        url: target,
        presentation: "hidden",
      });
      onTabChange(created.tab.tabId);
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <form
        className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          open();
        }}
      >
        <select
          aria-label="Browser tab"
          className="h-7 max-w-40 shrink-0 truncate rounded-md border border-border bg-card px-1.5 text-xs"
          value={current?.tabId ?? ""}
          onChange={(event) => onTabChange(event.currentTarget.value || null)}
        >
          <option value="">
            {tabs.data?.length ? "Pick a tab…" : "No tabs"}
          </option>
          {(tabs.data ?? []).map((tab) => (
            <option key={tab.tabId} value={tab.tabId}>
              {tab.title || tab.url}
            </option>
          ))}
        </select>
        <input
          aria-label="URL"
          placeholder={current?.url ?? "Open a URL in a new tab"}
          value={url}
          onChange={(event) => setUrl(event.currentTarget.value)}
          className="h-7 min-w-0 flex-1 rounded-md border border-border bg-card px-2 text-xs"
        />
        <button
          type="submit"
          aria-label="Open URL"
          title="Open in a new tab"
          className="rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="ArrowRight" className="size-3.5" />
        </button>
        {current ? (
          <>
            <button
              type="button"
              aria-label="Show in bb browser"
              title="Show in bb browser"
              className="rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
              onClick={() =>
                void run(() =>
                  browsers.revealTab({ ...scope, tabId: current.tabId }),
                )
              }
            >
              <Icon name="ArrowUpRight" className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label="Close browser tab"
              title="Close tab"
              className="rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
              onClick={() =>
                void run(async () => {
                  await browsers.closeTab({ ...scope, tabId: current.tabId });
                  onTabChange(null);
                })
              }
            >
              <Icon name="X" className="size-3.5" />
            </button>
          </>
        ) : null}
      </form>
      {notice ? (
        <p className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-destructive">
          {notice}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto bg-surface-recessed-solid p-2">
        {!current ? (
          <p className="p-2 text-sm text-muted-foreground">
            Pick one of the thread&apos;s browser tabs or open a URL.
          </p>
        ) : capture.data ? (
          <img
            alt={current.title || current.url}
            src={`data:${capture.data.mimeType};base64,${capture.data.base64}`}
            className={cn("w-full rounded border border-border bg-card")}
          />
        ) : (
          <p className="p-2 text-sm text-muted-foreground">
            {capture.error ?? "Capturing…"}
          </p>
        )}
      </div>
    </div>
  );
}
