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

type TeamRow = { key: string; name: string; visibility: Visibility };

/** The teams that see a thread, for the header button: "Public · Red", "Public · 2 teams". */
export function sharedLabel(teams: readonly TeamRow[], several: boolean): { label: string; detail: string; icon: string; visibility: Visibility } {
  const seeing = teams.filter((team) => team.visibility !== "hidden");
  const visibility: Visibility = seeing.some((team) => team.visibility === "public") ? "public" : seeing.length > 0 ? "read-only" : "hidden";
  const option = optionOf(visibility);
  if (!several || seeing.length === 0) return { label: option.label, detail: option.detail, icon: option.icon, visibility };
  if (seeing.length === 1) return { label: `${option.label} · ${seeing[0]!.name}`, detail: option.detail, icon: option.icon, visibility };
  const detail = seeing.map((team) => `${team.name}: ${optionOf(team.visibility).label}`).join(" · ");
  return { label: `${option.label} · ${seeing.length} teams`, detail, icon: option.icon, visibility };
}

let openDialog: (threadId: string) => void = () => undefined;

function OneTeam({ visibility, choose }: { visibility: Visibility | undefined; choose: (visibility: Visibility) => void }) {
  return (
    <div role="radiogroup" aria-label="Who sees it" className="flex flex-col gap-1">
      {OPTIONS.map((option) => {
        const selected = visibility === option.value;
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
              <span className="block text-xs text-muted-foreground">{option.detail}</span>
            </span>
            {selected ? <Icon name="Check" className="size-4 shrink-0" /> : null}
          </button>
        );
      })}
    </div>
  );
}

/** A row per team, each with its own choice. */
function SeveralTeams({ teams, choose }: { teams: readonly TeamRow[]; choose: (visibility: Visibility, team: string) => void }) {
  return (
    <div className="flex flex-col gap-2">
      {teams.map((team) => (
        <div key={team.key} className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-sm font-medium" title={team.name}>
            {team.name || "Team"}
          </span>
          <div role="radiogroup" aria-label={`Who in ${team.name} sees it`} className="flex shrink-0 rounded-md border border-border p-0.5">
            {OPTIONS.map((option) => {
              const selected = team.visibility === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  title={option.detail}
                  onClick={() => choose(option.value, team.key)}
                  className={cn(
                    "flex items-center gap-1.5 rounded px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    selected ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60",
                  )}
                >
                  <Icon name={option.icon} className="size-3.5 shrink-0" />
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function VisibilityDialog(_: ExperimentalAppOverlayProps) {
  const [threadId, setThreadId] = useState<string | null>(null);
  const info = useThreadInfo(threadId);
  const rpc = useMultiplayerRpc();
  const teamCount = useTeams().status?.teams.length ?? 0;
  useEffect(() => {
    openDialog = setThreadId;
    return () => {
      openDialog = () => undefined;
    };
  }, []);

  const save = (visibility: Visibility, team?: string): void => {
    if (threadId === null) return;
    // Shown at once; the answer corrects it.
    if (info !== null && team !== undefined) {
      const teams = info.teams.map((row) => (row.key === team ? { ...row, visibility } : row));
      setThreadInfo(threadId, { ...info, teams, visibility: sharedLabel(teams, true).visibility });
    }
    rpc.call("setVisibility", { threadId, visibility, ...(team === undefined ? {} : { team }) }).then(
      (next) => setThreadInfo(threadId, next),
      (error: unknown) => showErrorToast({ error, fallbackMessage: "Could not change who sees this thread" }),
    );
  };
  const several = teamCount > 1 && (info?.teams.length ?? 0) > 1;
  const publicSomewhere = info?.teams.some((team) => team.visibility === "public") ?? info?.visibility === "public";

  return (
    <Dialog open={threadId !== null} onOpenChange={(open) => !open && setThreadId(null)}>
      <DialogContent className={several ? "sm:max-w-md" : "sm:max-w-sm"}>
        <DialogHeader>
          <DialogTitle>Who sees this thread</DialogTitle>
        </DialogHeader>
        {several ? (
          <SeveralTeams teams={info?.teams ?? []} choose={save} />
        ) : (
          <OneTeam
            visibility={info?.visibility}
            choose={(visibility) => {
              save(visibility);
              setThreadId(null);
            }}
          />
        )}
        {publicSomewhere && info?.writeBlocked !== null && info?.writeBlocked !== undefined ? (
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
      // With one team the button looks as it always did.
      const { label, detail, icon } = sharedLabel(data.teams, data.several);
      return { label, detail, icon, run: () => openDialog(thread.id) };
    },
  });
}
