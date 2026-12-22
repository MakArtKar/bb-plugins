// Teams in the plugin's settings: join with a code, make a team, see who is
// online, invite people and withdraw invites, leave or delete a team.

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { experimental_copyToClipboard as copyToClipboard, useRealtime, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { CHANGED_CHANNEL, type hostOptionsSchema, type inviteSchema, type teamDetailsSchema, type CreateWhere } from "../shared/rpc.ts";
import { useMultiplayerRpc, useTeams, type Status, type TeamStatus } from "./data.ts";

type Invite = z.infer<typeof inviteSchema>;
type TeamDetails = z.infer<typeof teamDetailsSchema>;
type HostOptions = z.infer<typeof hostOptionsSchema>;

const STATE_TEXT: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  idle: "Connecting",
  reconnecting: "The hub does not answer. Trying again",
  unauthorized: "The hub does not know this membership any more",
  replaced: "Another bb joined with this membership",
  removed: "No longer in the team",
  paused: "Paused",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A word for a POSIX shell. */
function shellQuote(text: string): string {
  return /^[\w.@-]+$/u.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

/** The team name inside an invite code, for a friendlier Join button. */
function teamInCode(code: string): string | null {
  const compact = code.replace(/\s+/gu, "");
  if (!compact.startsWith("mp1.")) return null;
  try {
    const base64 = compact.slice(4).replace(/-/gu, "+").replace(/_/gu, "/");
    const json = new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
    const name = (JSON.parse(json) as { n?: unknown }).n;
    return typeof name === "string" && name !== "" ? name : null;
  } catch {
    return null;
  }
}

function daysLeft(expiresAt: number): string {
  const days = Math.ceil((expiresAt - Date.now()) / 86_400_000);
  return days <= 1 ? "works for less than a day" : `works for ${days} more days`;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function Panel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-medium">{title}</h4>
        <Button variant="ghost" size="icon" className="size-7" aria-label="Close" onClick={onClose}>
          <Icon name="X" className="size-4" />
        </Button>
      </div>
      {children}
    </div>
  );
}

function Confirm(props: { open: boolean; title: string; text: string; action: string; onConfirm: () => void; onClose: () => void }) {
  return (
    <Dialog open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{props.text}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              props.onConfirm();
              props.onClose();
            }}
          >
            {props.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---- joining and making teams -----------------------------------------------------------

function JoinPanel({ myName, onClose }: { myName: string; onClose: () => void }) {
  const rpc = useMultiplayerRpc();
  const [code, setCode] = useState("");
  const [name, setName] = useState(myName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const teamName = teamInCode(code);
  const join = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    rpc
      .call("joinCode", { code, name })
      .then((team) => {
        if (team.state === "connected") onClose();
        else setError(STATE_TEXT[team.state] ?? team.detail ?? "Could not join");
      })
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <Panel title="Join a team" onClose={onClose}>
      <form onSubmit={join} className="flex flex-col gap-3">
        <Field label="Invite code">
          <Input value={code} onChange={(event) => setCode(event.target.value)} placeholder="mp1.…" autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="Your name in the team">
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Alice" />
        </Field>
        {error === null ? null : <p className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="self-start" disabled={busy || code.trim() === "" || name.trim() === ""}>
          {busy ? "Joining…" : teamName === null ? "Join" : `Join ${teamName}`}
        </Button>
      </form>
    </Panel>
  );
}

type Where = { kind: "here" } | { kind: "machine"; hostId: string } | { kind: "server" } | { kind: "hub"; team: string };

function CreatePanel({ myName, owned, onClose }: { myName: string; owned: TeamStatus[]; onClose: () => void }) {
  const rpc = useMultiplayerRpc();
  const [options, setOptions] = useState<HostOptions | null>(null);
  const [teamName, setTeamName] = useState("");
  const [name, setName] = useState(myName);
  const [where, setWhere] = useState<Where>({ kind: "here" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    rpc.call("hostOptions").then(setOptions, (cause: unknown) => setError(errorText(cause)));
  }, [rpc]);

  const choices: Array<{ where: Where; title: string; detail: string; disabled?: boolean }> = [
    {
      where: { kind: "here" },
      title: "This computer",
      detail: options === null ? "…" : options.here.url === null ? (options.here.reason ?? "") : (options.here.reason ?? `Teammates connect to ${new URL(options.here.url).host}`),
      disabled: options !== null && options.here.url === null,
    },
    ...(options?.machines ?? []).map((machine) => ({
      where: { kind: "machine", hostId: machine.hostId } as Where,
      title: `My machine ${machine.name}`,
      detail: machine.connected ? "The hub runs there while the machine is on" : "Offline now",
      disabled: !machine.connected,
    })),
    { where: { kind: "server" }, title: "A server", detail: "Run one command there, then paste the code it prints" },
    ...owned.map((team) => ({ where: { kind: "hub", team: team.key } as Where, title: `${team.teamName}'s hub`, detail: team.hubUrl })),
  ];
  const same = (a: Where, b: Where) => JSON.stringify(a) === JSON.stringify(b);
  const serverCommand = options === null ? "…" : teamName.trim() === "" ? options.serverCommand : `${options.serverCommand} --team ${shellQuote(teamName.trim())}`;

  const create = (event: FormEvent): void => {
    event.preventDefault();
    if (where.kind === "server") return;
    setBusy(true);
    setError(null);
    rpc
      .call("createTeam", { teamName, myName: name, where: where as CreateWhere })
      .then(() => onClose())
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <Panel title="Create a team" onClose={onClose}>
      <form onSubmit={create} className="flex flex-col gap-3">
        <Field label="Team name">
          <Input value={teamName} onChange={(event) => setTeamName(event.target.value)} placeholder="Design" />
        </Field>
        <Field label="Your name in it">
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Alice" />
        </Field>
        <div role="radiogroup" aria-label="Where its hub runs" className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">Where its hub runs</span>
          {choices.map((choice) => {
            const selected = same(choice.where, where);
            return (
              <button
                key={JSON.stringify(choice.where)}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={choice.disabled}
                onClick={() => setWhere(choice.where)}
                className={cn(
                  "flex items-center gap-3 rounded-md border px-3 py-2 text-left disabled:opacity-50",
                  selected ? "border-foreground/40 bg-accent" : "border-border hover:bg-accent",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">{choice.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{choice.detail}</span>
                </span>
                {selected ? <Icon name="Check" className="size-4 shrink-0" /> : null}
              </button>
            );
          })}
        </div>
        {where.kind === "server" ? (
          <div className="flex flex-col gap-2 text-xs text-muted-foreground">
            <span>On the server, run:</span>
            <code className="break-all rounded-md bg-muted px-2 py-1.5 font-mono text-foreground">{serverCommand}</code>
            <span>It prints an owner code. Paste it in Join a team.</span>
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => void copyToClipboard({ text: serverCommand })}>
              Copy the command
            </Button>
          </div>
        ) : (
          <>
            {error === null ? null : <p className="text-sm text-destructive">{error}</p>}
            <Button type="submit" className="self-start" disabled={busy || teamName.trim() === "" || name.trim() === ""}>
              {busy ? "Creating…" : "Create"}
            </Button>
          </>
        )}
      </form>
    </Panel>
  );
}

// ---- one team ---------------------------------------------------------------------------

function InviteRow({ invite, onRevoke }: { invite: Invite; onRevoke: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <li className="flex items-center gap-2 text-sm">
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          {invite.note ?? "Invite"}
          {invite.role === "admin" ? " · admin" : ""}
        </span>
        <span className="block text-xs text-muted-foreground">{daysLeft(invite.expiresAt)}</span>
      </span>
      {invite.code === null ? null : (
        <Button variant="outline" size="sm" onClick={() => void copyToClipboard({ text: invite.code ?? "" }).then((done) => setCopied(done))}>
          {copied ? "Copied" : "Copy"}
        </Button>
      )}
      <Button variant="ghost" size="sm" onClick={onRevoke}>
        Revoke
      </Button>
    </li>
  );
}

function InviteForm({ onCreate }: { onCreate: (role: "admin" | "member", note: string) => Promise<void> }) {
  const [note, setNote] = useState("");
  const [admin, setAdmin] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    onCreate(admin ? "admin" : "member", note)
      .then(() => {
        setNote("");
        setAdmin(false);
      })
      .finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <Input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Who it is for (optional)" className="h-8 min-w-40 flex-1 text-sm" />
      <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <input type="checkbox" checked={admin} onChange={(event) => setAdmin(event.target.checked)} />
        As an admin
      </label>
      <Button type="submit" size="sm" disabled={busy}>
        {busy ? "Making…" : "Make an invite code"}
      </Button>
    </form>
  );
}

function TeamCard({ team, onlyTeam }: { team: TeamStatus; onlyTeam: boolean }) {
  const rpc = useMultiplayerRpc();
  const [details, setDetails] = useState<TeamDetails | null>(null);
  const [fresh, setFresh] = useState<Invite | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | { title: string; text: string; action: string; run: () => Promise<unknown> }>(null);
  const isAdmin = team.role === "admin" && team.state === "connected";

  const load = useCallback(() => {
    if (!isAdmin) {
      setDetails(null);
      return;
    }
    rpc.call("team", { team: team.key }).then(setDetails, () => undefined);
  }, [isAdmin, rpc, team.key]);
  useEffect(load, [load]);
  useRealtime(CHANGED_CHANNEL, load);

  const act = (task: Promise<unknown>): void => {
    setError(null);
    task.then(load, (cause: unknown) => setError(errorText(cause)));
  };
  const others = team.members.filter((member) => member.id !== team.me?.id);
  const hosted = team.hosted === null ? null : team.hosted.kind === "here" ? "Its hub runs on this computer" : `Its hub runs on ${team.hosted.machine}`;
  const away = team.state === "removed" || team.state === "unauthorized";

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <header className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">{team.teamName || "Team"}</h4>
        {team.role === "admin" ? <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">admin</span> : null}
        {!onlyTeam && team.isDefault ? <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">new threads go here</span> : null}
        <span className="flex-1" />
        {!onlyTeam && !team.isDefault ? (
          <Button variant="ghost" size="sm" onClick={() => act(rpc.call("setDefaultTeam", { team: team.key }))}>
            Share new threads here
          </Button>
        ) : null}
      </header>
      <p className="text-xs text-muted-foreground">
        {team.state === "removed" ? (team.detail ?? STATE_TEXT.removed) : (STATE_TEXT[team.state] ?? team.state)}
        {hosted === null ? "" : ` · ${hosted}`}
      </p>

      <ul className="flex flex-col gap-1.5">
        {team.me === null ? null : (
          <li className="flex items-center gap-2 text-sm">
            <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
            <span>{team.me.name}</span>
            <span className="text-xs text-muted-foreground">you</span>
          </li>
        )}
        {others.map((member) => (
          <li key={member.id} className="group flex items-center gap-2 text-sm">
            <span className={cn("size-2 rounded-full", member.online ? "bg-emerald-500" : "bg-muted-foreground/40")} aria-hidden />
            <span>{member.name}</span>
            <span className="text-xs text-muted-foreground">
              {member.role === "admin" ? "admin · " : ""}
              {member.online ? "online" : "offline"}
            </span>
            <span className="flex-1" />
            {isAdmin ? (
              <span className="flex gap-1 opacity-60 group-hover:opacity-100">
                <Button variant="ghost" size="sm" onClick={() => act(rpc.call("setRole", { team: team.key, id: member.id, role: member.role === "admin" ? "member" : "admin" }))}>
                  {member.role === "admin" ? "Make member" : "Make admin"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setConfirm({
                      title: `Remove ${member.name}?`,
                      text: `${member.name} stops seeing ${team.teamName}'s threads, and you stop seeing theirs. To come back they need a new invite.`,
                      action: "Remove",
                      run: () => rpc.call("removeMember", { team: team.key, id: member.id }),
                    })
                  }
                >
                  Remove
                </Button>
              </span>
            ) : null}
          </li>
        ))}
        {team.state === "connected" && others.length === 0 ? <li className="text-xs text-muted-foreground">Nobody else is in the team yet.</li> : null}
      </ul>

      {isAdmin ? (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <span className="text-xs font-medium text-muted-foreground">Invites</span>
          {fresh?.code ? (
            <div className="flex flex-col gap-2 rounded-md bg-muted p-2">
              <code className="break-all font-mono text-xs">{fresh.code}</code>
              <span className="text-xs text-muted-foreground">Send it to one person. They paste it in Settings, Multiplayer, Join a team. It {daysLeft(fresh.expiresAt)}.</span>
              <Button size="sm" variant="outline" className="self-start" onClick={() => void copyToClipboard({ text: fresh.code ?? "" })}>
                Copy the code
              </Button>
            </div>
          ) : null}
          <ul className="flex flex-col gap-1.5">
            {(details?.invites ?? []).map((invite) => (
              <InviteRow
                key={invite.id}
                invite={invite}
                onRevoke={() => act(rpc.call("revokeInvite", { team: team.key, id: invite.id }).then(() => setFresh((shown) => (shown?.id === invite.id ? null : shown))))}
              />
            ))}
          </ul>
          <InviteForm
            onCreate={(role, note) =>
              rpc.call("invite", { team: team.key, role, ...(note.trim() === "" ? {} : { note: note.trim() }) }).then(
                (invite) => {
                  setFresh(invite);
                  load();
                },
                (cause: unknown) => setError(errorText(cause)),
              )
            }
          />
        </div>
      ) : null}

      {error === null ? null : <p className="text-sm text-destructive">{error}</p>}

      <footer className="flex flex-wrap gap-2 border-t border-border pt-3">
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            setConfirm({
              title: away ? `Forget ${team.teamName || "this team"}?` : `Leave ${team.teamName || "this team"}?`,
              text: "You stop seeing its threads and it stops seeing yours. Copies already here stay. To come back you need a new invite.",
              action: away ? "Forget" : "Leave",
              run: () => rpc.call("leave", { team: team.key, force: away || team.state !== "connected" }),
            })
          }
        >
          {away ? "Forget this team" : "Leave the team"}
        </Button>
        {isAdmin ? (
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive"
            onClick={() =>
              setConfirm({
                title: `Delete ${team.teamName}?`,
                text: "Everyone in it is disconnected and the team is gone for good. Copies already in people's bb stay.",
                action: "Delete the team",
                run: () => rpc.call("deleteTeam", { team: team.key }),
              })
            }
          >
            Delete the team
          </Button>
        ) : null}
      </footer>

      <Confirm
        open={confirm !== null}
        title={confirm?.title ?? ""}
        text={confirm?.text ?? ""}
        action={confirm?.action ?? ""}
        onClose={() => setConfirm(null)}
        onConfirm={() => confirm !== null && act(confirm.run())}
      />
    </section>
  );
}

// ---- the page ---------------------------------------------------------------------------

function PauseRow({ status, onChange }: { status: Status; onChange: () => void }) {
  return (
    <label className="flex items-center gap-2 text-sm text-muted-foreground">
      <input type="checkbox" checked={status.paused} onChange={onChange} />
      Pause: appear offline in every team until you turn this off
    </label>
  );
}

function Teams() {
  const rpc = useMultiplayerRpc();
  const { status, refresh } = useTeams();
  const [panel, setPanel] = useState<"join" | "create" | null>(null);
  const myName = useMemo(() => status?.teams.find((team) => team.me !== null)?.me?.name ?? "", [status]);
  if (status === null) return null;
  const owned = status.teams.filter((team) => team.owner && team.state === "connected");
  const close = (): void => {
    setPanel(null);
    refresh();
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant={panel === "join" ? "secondary" : "default"} onClick={() => setPanel(panel === "join" ? null : "join")}>
          Join a team
        </Button>
        <Button size="sm" variant={panel === "create" ? "secondary" : "outline"} onClick={() => setPanel(panel === "create" ? null : "create")}>
          Create a team
        </Button>
      </div>
      {panel === "join" ? <JoinPanel myName={myName} onClose={close} /> : null}
      {panel === "create" ? <CreatePanel myName={myName} owned={owned} onClose={close} /> : null}
      {status.teams.length === 0 && panel === null ? (
        <p className="text-sm text-muted-foreground">You are in no team yet. Join one with an invite code, or create one and invite people.</p>
      ) : null}
      {status.teams.map((team) => (
        <TeamCard key={team.key} team={team} onlyTeam={status.teams.length === 1} />
      ))}
      {status.teams.length > 0 ? <PauseRow status={status} onChange={() => void rpc.call("pause", { paused: !status.paused }).then(refresh)} /> : null}
    </div>
  );
}

export function registerTeam(app: PluginAppBuilder): void {
  app.slots.settingsSection({ id: "team", title: "Teams", component: Teams });
}
