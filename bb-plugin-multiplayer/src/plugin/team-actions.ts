// Joining, leaving and running teams, for the command line and the app.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HubRequestError, joinWithInvite, normalizeHubUrl } from "../../hub/client.ts";
import { HUB_METHODS, encodeInviteCode, type JoinResult, type PublicInvite, type Role, type TeamDetails } from "../../hub/protocol.ts";
import type { CreateWhere } from "../shared/rpc.ts";
import type { MultiplayerStatus, Relay, TeamStatus } from "./relay.ts";
import type { Hosted } from "./teams.ts";

export interface InviteView extends PublicInvite {
  /** The code itself, when this bb made the invite. */
  code: string | null;
}

export interface TeamView {
  team: TeamStatus;
  invites: InviteView[];
}

/** A hub this bb starts for a new team: here, or on one of its machines. */
export interface HubHosting {
  /** Start (or find) the hub and make the team with me as its admin. */
  create(where: Exclude<CreateWhere, { kind: "hub" }>, teamName: string, myName: string): Promise<JoinResult & { hubUrl: string; hosted: Hosted }>;
  /** The team is gone: the hub may stop when it has no teams left. */
  released(hosted: Hosted): Promise<void>;
}

const CODES = "invite-codes";

type SavedCode = { team: string; id: string; code: string; expiresAt: number };

export class TeamActions {
  private readonly bb: BbPluginApi;
  private readonly relay: Relay;
  private readonly hosting: HubHosting | null;

  constructor(options: { bb: BbPluginApi; relay: Relay; hosting?: HubHosting }) {
    this.bb = options.bb;
    this.relay = options.relay;
    this.hosting = options.hosting ?? null;
  }

  status(): MultiplayerStatus {
    return this.relay.status();
  }

  private teamStatus(team: string): TeamStatus {
    const found = this.relay.status().teams.find((candidate) => candidate.key === team);
    if (found === undefined) throw new HubRequestError("team_not_found", "You are not in that team");
    return found;
  }

  /** A team by key, id or name (the command line uses names). */
  resolve(ref: string): string {
    const entry = this.relay.book.find(ref);
    if (entry === null) throw new HubRequestError("team_not_found", `You are not in a team called ${ref}`);
    return entry.key;
  }

  // ---- joining --------------------------------------------------------------------------

  async joinCode(code: string, name: string): Promise<TeamStatus> {
    const joined = await joinWithInvite(code, name);
    return this.added(joined.hubUrl, joined, null);
  }

  /** Join with a member token from the hub's command line (scripts). */
  async joinToken(hubUrl: string, token: string): Promise<TeamStatus> {
    const url = normalizeHubUrl(hubUrl); // says what is wrong with a bad address before anything is saved
    const known = this.relay.book.list().find((entry) => entry.token === token.trim());
    if (known !== undefined) return this.teamStatus(known.key);
    const entry = await this.relay.addTeam({
      hubUrl: url,
      token: token.trim(),
      teamId: null,
      teamName: "",
      memberId: null,
      memberName: "",
      role: "member",
      owner: false,
      joinedAt: Date.now(),
      hosted: null,
    });
    return (await this.relay.settled(entry.key)) ?? this.teamStatus(entry.key);
  }

  private async added(hubUrl: string, joined: JoinResult, hosted: Hosted | null): Promise<TeamStatus> {
    const twin = this.relay.book.list().find((entry) => entry.hubUrl === hubUrl && entry.teamId === joined.team.id);
    // Joined twice (a second code for the same team): the new membership replaces the old one.
    if (twin !== undefined) await this.relay.forgetTeam(twin.key);
    const entry = await this.relay.addTeam({
      hubUrl,
      token: joined.token,
      teamId: joined.team.id,
      teamName: joined.team.name,
      memberId: joined.member.id,
      memberName: joined.member.name,
      role: joined.member.role ?? "member",
      owner: joined.member.owner ?? false,
      joinedAt: Date.now(),
      hosted,
    });
    return (await this.relay.settled(entry.key)) ?? this.teamStatus(entry.key);
  }

  // ---- making teams ---------------------------------------------------------------------

  async createTeam(where: CreateWhere, teamName: string, myName: string): Promise<TeamStatus> {
    if (where.kind === "hub") {
      const entry = this.relay.book.get(where.team);
      if (entry === null) throw new HubRequestError("team_not_found", "You are not in that team");
      const made = await this.relay.hubRequest<JoinResult>(where.team, HUB_METHODS.teamCreate, { name: teamName });
      return this.added(entry.hubUrl, made, null);
    }
    if (this.hosting === null) throw new HubRequestError("unsupported", "This bb cannot run a hub");
    const made = await this.hosting.create(where, teamName, myName);
    return this.added(made.hubUrl, made, made.hosted);
  }

  // ---- leaving --------------------------------------------------------------------------

  /** Leave a team. Offline, the hub is not told unless `force` forgets the team here anyway. */
  async leave(team: string, force = false): Promise<MultiplayerStatus> {
    const status = this.teamStatus(team);
    if (status.state === "connected") {
      await this.relay.hubRequest(team, HUB_METHODS.teamLeave);
    } else if (!force && status.state !== "removed" && status.state !== "unauthorized") {
      throw new HubRequestError("offline", `${status.teamName || "The team"}'s hub cannot be reached, so it cannot be told. Leave anyway to forget the team here.`);
    }
    await this.forget(team);
    return this.status();
  }

  /** An admin deletes the team for everyone. */
  async deleteTeam(team: string): Promise<MultiplayerStatus> {
    await this.relay.hubRequest(team, HUB_METHODS.teamDelete);
    await this.forget(team);
    return this.status();
  }

  private async forget(team: string): Promise<void> {
    const hosted = this.relay.book.get(team)?.hosted ?? null;
    await this.relay.forgetTeam(team);
    await this.dropCodes((saved) => saved.team === team);
    if (hosted !== null && this.hosting !== null) {
      await this.hosting.released(hosted).catch((error: unknown) => this.bb.log.warn(`could not stop the hub: ${String(error)}`));
    }
  }

  // ---- running a team -------------------------------------------------------------------

  async details(team: string): Promise<TeamView> {
    const status = this.teamStatus(team);
    if (status.state !== "connected" || status.role !== "admin") return { team: status, invites: [] };
    const info = await this.relay.hubRequest<TeamDetails>(team, HUB_METHODS.teamInfo);
    const saved = await this.codes();
    const live = new Set(info.invites.map((invite) => invite.id));
    // Codes of invites that were used, revoked or ran out are of no use any more.
    await this.dropCodes((code) => code.team === team && !live.has(code.id));
    return {
      team: this.teamStatus(team),
      invites: info.invites.map((invite) => ({ ...invite, code: saved.find((code) => code.team === team && code.id === invite.id)?.code ?? null })),
    };
  }

  async invite(team: string, role: Role, note?: string): Promise<InviteView> {
    const entry = this.relay.book.get(team);
    if (entry === null) throw new HubRequestError("team_not_found", "You are not in that team");
    const { invite, secret } = await this.relay.hubRequest<{ invite: PublicInvite; secret: string }>(team, HUB_METHODS.inviteCreate, { role, note });
    const code = encodeInviteCode({ hubUrl: entry.hubUrl, secret, teamName: this.teamStatus(team).teamName || null });
    const saved = await this.codes();
    saved.push({ team, id: invite.id, code, expiresAt: invite.expiresAt });
    await this.bb.storage.kv.set(CODES, saved);
    return { ...invite, code };
  }

  async revokeInvite(team: string, id: string): Promise<TeamView> {
    await this.relay.hubRequest(team, HUB_METHODS.inviteRevoke, { id });
    return this.details(team);
  }

  async removeMember(team: string, id: string): Promise<TeamView> {
    await this.relay.hubRequest(team, HUB_METHODS.memberRemove, { id });
    return this.details(team);
  }

  async setRole(team: string, id: string, role: Role): Promise<TeamView> {
    await this.relay.hubRequest(team, HUB_METHODS.memberRole, { id, role });
    return this.details(team);
  }

  async rename(team: string, name: string): Promise<TeamView> {
    await this.relay.hubRequest(team, HUB_METHODS.teamRename, { name });
    return this.details(team);
  }

  async setDefault(team: string): Promise<MultiplayerStatus> {
    await this.relay.setDefaultTeam(team);
    return this.status();
  }

  async pause(paused: boolean): Promise<MultiplayerStatus> {
    await this.relay.setPaused(paused);
    return this.status();
  }

  private async codes(): Promise<SavedCode[]> {
    const now = Date.now();
    return ((await this.bb.storage.kv.get<SavedCode[]>(CODES)) ?? []).filter((code) => code.expiresAt > now);
  }

  private async dropCodes(drop: (code: SavedCode) => boolean): Promise<void> {
    const saved = await this.codes();
    const kept = saved.filter((code) => !drop(code));
    await this.bb.storage.kv.set(CODES, kept);
  }
}
