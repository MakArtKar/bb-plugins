// The team in the plugin's settings: join, see who is online, leave.

import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { useTeams } from "./data.ts";

const STATE_TEXT: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "The hub does not answer. Trying again",
  unauthorized: "The hub does not know this token",
  replaced: "Another bb joined with this token",
};

function Team() {
  const { status } = useTeams();
  if (status === null) return null;
  return (
    <ul className="flex flex-col gap-2">
      {status.teams.map((team) => (
        <li key={team.key} className="text-sm">
          {team.teamName} · {STATE_TEXT[team.state] ?? team.state}
        </li>
      ))}
    </ul>
  );
}

export function registerTeam(app: PluginAppBuilder): void {
  app.slots.settingsSection({ id: "team", title: "Team", component: Team });
}
