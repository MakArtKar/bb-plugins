// The team in the plugin's settings: join, see who is online, leave.

import { useState, type FormEvent } from "react";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useMultiplayerRpc, useTeam, type TeamStatus } from "./data.ts";

const STATE_TEXT: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "The hub does not answer. Trying again",
  unauthorized: "The hub does not know this token",
  replaced: "Another bb joined with this token",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function JoinForm({ onJoined }: { onJoined: (status: TeamStatus) => void }) {
  const rpc = useMultiplayerRpc();
  const [hubUrl, setHubUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const join = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    rpc
      .call("join", { hubUrl, token })
      .then((status) => {
        onJoined(status);
        if (status.state !== "connected") setError(STATE_TEXT[status.state] ?? status.detail ?? "Could not join");
      })
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <form onSubmit={join} className="flex flex-col gap-3">
      <Input value={hubUrl} onChange={(event) => setHubUrl(event.target.value)} placeholder="wss://team.example.com" aria-label="Hub address" />
      <Input value={token} onChange={(event) => setToken(event.target.value)} type="password" autoComplete="off" placeholder="Token" aria-label="Token" />
      {error === null ? null : <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" className="self-start" disabled={busy || hubUrl.trim() === "" || token.trim() === ""}>
        Join
      </Button>
    </form>
  );
}

function Team() {
  const rpc = useMultiplayerRpc();
  const { status, setStatus } = useTeam();
  if (status === null) return null;
  if (status.state === "off" || status.state === "unauthorized") return <JoinForm onJoined={setStatus} />;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {STATE_TEXT[status.state] ?? status.state}
        {status.hubUrl === null ? null : ` · ${status.hubUrl}`}
      </p>
      <ul className="flex flex-col gap-2">
        {status.members.map((member) => (
          <li key={member.id} className="flex items-center gap-2 text-sm">
            <span className={cn("size-2 rounded-full", member.online ? "bg-emerald-500" : "bg-muted-foreground/40")} aria-hidden />
            <span>{member.name}</span>
            <span className="text-xs text-muted-foreground">{member.id === status.me?.id ? "you" : member.online ? "online" : "offline"}</span>
          </li>
        ))}
      </ul>
      <Button variant="outline" className="self-start" onClick={() => void rpc.call("leave").then(setStatus)}>
        Leave the team
      </Button>
    </div>
  );
}

export function registerTeam(app: PluginAppBuilder): void {
  app.slots.settingsSection({ id: "team", title: "Team", component: Team });
}
