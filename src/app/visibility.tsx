// Who sees a thread: the button at the top of the thread and its dialog.

import { useEffect, useState } from "react";
import type { ExperimentalAppOverlayProps, PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { experimental_showErrorToast as showErrorToast } from "@get-bb/plugin-sdk/app";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { Visibility } from "../shared/wire.ts";
import { setThreadInfo, useMultiplayerRpc, useTeams, useThreadInfo } from "./data.ts";

const OPTIONS: ReadonlyArray<{ value: Visibility; label: string; detail: string; icon: string }> = [
  { value: "public", label: "Public", detail: "Teammates read it and write in it", icon: "Globe" },
  { value: "read-only", label: "Read-only", detail: "Teammates read it", icon: "Eye" },
  { value: "hidden", label: "Hidden", detail: "Only you", icon: "EyeOff" },
];

const optionOf = (visibility: Visibility) => OPTIONS.find((option) => option.value === visibility)!;

let openDialog: (threadId: string) => void = () => undefined;

function VisibilityDialog(_: ExperimentalAppOverlayProps) {
  const [threadId, setThreadId] = useState<string | null>(null);
  const info = useThreadInfo(threadId);
  const rpc = useMultiplayerRpc();
  const teams = useTeams().status?.teams ?? [];
  useEffect(() => {
    openDialog = setThreadId;
    return () => {
      openDialog = () => undefined;
    };
  }, []);

  const save = (visibility: Visibility, team?: string): Promise<void> => {
    if (threadId === null) return Promise.resolve();
    return rpc.call("setVisibility", { threadId, visibility, ...(team === undefined ? {} : { team }) }).then(
      (next) => setThreadInfo(threadId, next),
      (error: unknown) => showErrorToast({ error, fallbackMessage: "Could not change who sees this thread" }),
    );
  };
  const choose = (visibility: Visibility): void => {
    void save(visibility);
    setThreadId(null);
  };
  // Hidden stays hidden in the new team; a shared thread is shared with the new team instead.
  const moveTo = (team: string): void => void save(info?.visibility ?? "hidden", team);

  return (
    <Dialog open={threadId !== null} onOpenChange={(open) => !open && setThreadId(null)}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Who sees this thread</DialogTitle>
        </DialogHeader>
        {teams.length > 1 ? (
          <div role="radiogroup" aria-label="Team" className="flex flex-wrap gap-1.5">
            {teams.map((team) => {
              const selected = info?.team?.key === team.key;
              return (
                <button
                  key={team.key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => moveTo(team.key)}
                  className={cn(
                    "rounded-full border px-3 py-1 text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    selected ? "border-foreground/40 bg-accent font-medium" : "border-border text-muted-foreground",
                  )}
                >
                  {team.teamName || "Team"}
                </button>
              );
            })}
          </div>
        ) : null}
        <div role="radiogroup" aria-label="Who sees it" className="flex flex-col gap-1">
          {OPTIONS.map((option) => {
            const selected = info?.visibility === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => choose(option.value)}
                className={cn(
                  "flex items-center gap-3 rounded-md px-3 py-2.5 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  selected && "bg-accent",
                )}
              >
                <Icon name={option.icon} className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{option.label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {option.value !== "hidden" && teams.length > 1 && info?.team !== null && info?.team !== undefined ? option.detail.replace("Teammates", `${info.team.name}`) : option.detail}
                  </span>
                </span>
                {selected ? <Icon name="Check" className="size-4 shrink-0" /> : null}
              </button>
            );
          })}
        </div>
        {info?.visibility === "public" && info.writeBlocked !== null ? (
          <p className="text-xs text-muted-foreground">Teammates cannot write in this thread: {info.writeBlocked}.</p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function registerVisibility(app: PluginAppBuilder): void {
  app.slots.experimental_appOverlay({ id: "visibility", component: VisibilityDialog });
  app.slots.experimental_threadAction({
    id: "visibility",
    title: "Who sees this thread",
    icon: "Globe",
    group: "share",
    placement: "header",
    useData: ({ threadIds }) => {
      const info = useThreadInfo(threadIds[0] ?? null);
      const several = (useTeams().status?.teams.length ?? 0) > 1;
      return info === null ? null : { ...info, several };
    },
    item: ({ thread, data }) => {
      if (data === null || data.kind !== "own" || !data.joined) return null;
      const option = optionOf(data.visibility);
      // With one team the button looks as it always did.
      const team = !data.several || data.visibility === "hidden" || data.team === null ? "" : ` · ${data.team.name}`;
      return { label: `${option.label}${team}`, detail: option.detail, icon: option.icon, run: () => openDialog(thread.id) };
    },
  });
}
