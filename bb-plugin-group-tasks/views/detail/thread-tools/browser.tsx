import { useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { errorMessage } from "../../../shared/errors.js";
import { usePolled } from "./data.js";

const CAPTURE_MS = 1_500;

export interface BrowserTarget {
  hostId: string;
  instanceId: string;
  generation: string;
}

/** The bb desktop browser window a new tab should open in. */
export async function findBrowserTarget(
  sdk: ReturnType<typeof useSdk>,
  hostId: string,
): Promise<BrowserTarget> {
  const { instances } = await sdk.experimental_desktopBrowsers.listInstances({
    hostId,
  });
  const instance = instances[0];
  if (!instance) throw new Error("No bb desktop browser on this host.");
  return {
    hostId,
    instanceId: instance.instanceId,
    generation: instance.generation,
  };
}

// One of the thread's browser tabs, the same tab the thread page's Browser
// shows (its id is the desktop tab id). A plugin cannot embed a live tab, so
// this shows a screenshot that refreshes while visible; "Show in bb" brings
// the real tab up in bb's browser.
export function ThreadBrowser({
  threadId,
  tabId,
  title,
  url,
  target,
  onOpenUrl,
  onClose,
}: {
  threadId: string;
  tabId: string;
  title: string | null;
  url: string;
  target: BrowserTarget | null;
  onOpenUrl: (url: string) => void;
  onClose: () => void;
}) {
  const sdk = useSdk();
  const browsers = sdk.experimental_desktopBrowsers;
  const [address, setAddress] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const scope = target ? { ...target, threadId, tabId } : null;
  const capture = usePolled(
    async () => (scope ? browsers.captureTab(scope) : null),
    [browsers, scope?.instanceId, scope?.generation, tabId],
    CAPTURE_MS,
  );

  const run = async (action: () => Promise<unknown>) => {
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice(errorMessage(error));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <form
        className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          const next = address.trim();
          if (!next) return;
          setAddress("");
          onOpenUrl(next);
        }}
      >
        <input
          aria-label="URL"
          placeholder={url || "Open a URL in a new tab"}
          title={title ?? url}
          value={address}
          onChange={(event) => setAddress(event.currentTarget.value)}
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
        <button
          type="button"
          aria-label="Show in bb browser"
          title="Show in bb browser"
          disabled={!scope}
          className="rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
          onClick={() => scope && void run(() => browsers.revealTab(scope))}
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
              if (scope) await browsers.closeTab(scope).catch(() => {});
              onClose();
            })
          }
        >
          <Icon name="X" className="size-3.5" />
        </button>
      </form>
      {notice ? (
        <p className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-destructive">
          {notice}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto bg-surface-recessed-solid p-2">
        {!scope ? (
          <p className="p-2 text-sm text-muted-foreground">
            This tab has no desktop browser window. Open it on the thread page.
          </p>
        ) : capture.data ? (
          <img
            alt={title || url}
            src={`data:${capture.data.mimeType};base64,${capture.data.base64}`}
            className="w-full rounded border border-border bg-card"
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
