// The teams this bb is in, kept in the plugin's own storage (member tokens
// included: they never reach the app).
//
// Inside the plugin a teammate is a peer: `<team key>:<member id>`. Member ids
// come from a team's hub and repeat across teams (two teams may each have an
// "alice"), so everything stored or routed per teammate uses the peer id.
// Thread content (turn ids, replay markers) keeps the hub's member ids; it is
// read in the context of the thread's team.

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { roleSchema } from "../../hub/protocol.ts";

export const hostedSchema = z.union([
  z.object({ kind: z.literal("here"), port: z.number().int() }),
  z.object({ kind: z.literal("machine"), hostId: z.string(), machine: z.string(), port: z.number().int() }),
]);
export type Hosted = z.infer<typeof hostedSchema>;

export const teamEntrySchema = z.object({
  key: z.string().regex(/^[a-z0-9]{1,16}$/u),
  hubUrl: z.string().min(1),
  /** Null until the hub's first welcome (a team joined with a bare token). */
  teamId: z.string().nullable(),
  teamName: z.string(),
  memberId: z.string().nullable(),
  memberName: z.string(),
  token: z.string().min(1),
  role: roleSchema.default("member"),
  owner: z.boolean().default(false),
  joinedAt: z.number(),
  /** This bb runs the team's hub: here, or on one of its machines. */
  hosted: hostedSchema.nullable().default(null),
});
export type TeamEntry = z.infer<typeof teamEntrySchema>;

const TEAMS = "teams";
const DEFAULT_TEAM = "default-team";
/** Keys of teams left, by hub and team id: coming back to a team keeps its copies. */
const FORMER = "former-teams";

const identity = (entry: { hubUrl: string; teamId: string | null }): string | null => (entry.teamId === null ? null : `${entry.hubUrl}#${entry.teamId}`);

export interface KeyValue {
  get<T>(key: string): Promise<T | undefined | null>;
  set(key: string, value: unknown): Promise<void>;
}

export function peerId(teamKey: string, memberId: string): string {
  return `${teamKey}:${memberId}`;
}

export function splitPeer(peer: string): { team: string; member: string } {
  const at = peer.indexOf(":");
  return at < 0 ? { team: "", member: peer } : { team: peer.slice(0, at), member: peer.slice(at + 1) };
}

/** Another member of the same team as `peer`. */
export function teammateOf(peer: string, memberId: string): string {
  return peerId(splitPeer(peer).team, memberId);
}

export function newTeamKey(): string {
  return randomBytes(4).toString("hex").slice(0, 6);
}

/** The list of teams and which one new threads go to. Edits are one at a time. */
export class TeamBook {
  private entries: TeamEntry[] = [];
  private defaultKey: string | null = null;
  private former: Record<string, string> = {};
  private queue: Promise<unknown> = Promise.resolve();
  private readonly kv: KeyValue;

  constructor(kv: KeyValue) {
    this.kv = kv;
  }

  async load(): Promise<void> {
    const raw = (await this.kv.get<unknown[]>(TEAMS)) ?? [];
    this.entries = raw.flatMap((item) => {
      const parsed = teamEntrySchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
    this.defaultKey = (await this.kv.get<string>(DEFAULT_TEAM)) ?? null;
    this.former = (await this.kv.get<Record<string, string>>(FORMER)) ?? {};
  }

  list(): TeamEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  get(key: string): TeamEntry | null {
    const entry = this.entries.find((candidate) => candidate.key === key);
    return entry === undefined ? null : { ...entry };
  }

  /** The team new threads go to: the chosen one, else the first. */
  defaultTeam(): string | null {
    if (this.defaultKey !== null && this.entries.some((entry) => entry.key === this.defaultKey)) return this.defaultKey;
    return this.entries[0]?.key ?? null;
  }

  private edit<T>(change: () => T): Promise<T> {
    const run = this.queue.then(async () => {
      const result = change();
      await this.kv.set(TEAMS, this.entries);
      await this.kv.set(DEFAULT_TEAM, this.defaultKey);
      await this.kv.set(FORMER, this.former);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  add(entry: Omit<TeamEntry, "key"> & { key?: string }): Promise<TeamEntry> {
    return this.edit(() => {
      const taken = new Set(this.entries.map((candidate) => candidate.key));
      const known = identity(entry);
      let key = entry.key ?? (known === null ? undefined : this.former[known]) ?? newTeamKey();
      while (taken.has(key)) key = newTeamKey();
      const added = teamEntrySchema.parse({ ...entry, key });
      this.entries.push(added);
      return { ...added };
    });
  }

  update(key: string, patch: Partial<Omit<TeamEntry, "key">>): Promise<TeamEntry | null> {
    return this.edit(() => {
      const entry = this.entries.find((candidate) => candidate.key === key);
      if (entry === undefined) return null;
      Object.assign(entry, patch);
      return { ...entry };
    });
  }

  remove(key: string): Promise<boolean> {
    return this.edit(() => {
      const before = this.entries.length;
      const gone = this.entries.find((entry) => entry.key === key);
      const known = gone === undefined ? null : identity(gone);
      if (known !== null) this.former[known] = key;
      this.entries = this.entries.filter((entry) => entry.key !== key);
      if (this.defaultKey === key) this.defaultKey = null;
      return this.entries.length !== before;
    });
  }

  setDefault(key: string): Promise<void> {
    return this.edit(() => {
      if (!this.entries.some((entry) => entry.key === key)) throw new Error(`No team ${key}`);
      this.defaultKey = key;
    });
  }

  /** A team by key, id or name (for the command line). */
  find(ref: string): TeamEntry | null {
    const wanted = ref.trim().toLowerCase();
    const entry =
      this.entries.find((candidate) => candidate.key === ref) ??
      this.entries.find((candidate) => candidate.teamId === wanted) ??
      this.entries.find((candidate) => candidate.teamName.toLowerCase() === wanted);
    return entry === undefined ? null : { ...entry };
  }
}
