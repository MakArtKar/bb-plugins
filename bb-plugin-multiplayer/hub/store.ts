// Teams, their members and invites. The hub keeps only a SHA-256 of each
// member token and invite secret, so a leaked state file leaks no credentials.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { memberIdSchema, roleSchema, type Role } from "./protocol.ts";

/** How long an invite code works. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/u);

export const storedMemberSchema = z.object({
  id: memberIdSchema,
  name: z.string().min(1).max(120),
  tokenHash: hashSchema,
  role: roleSchema.default("member"),
  /** May create more teams on this hub. */
  owner: z.boolean().default(false),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable().default(null),
});
export type StoredMember = z.infer<typeof storedMemberSchema>;

export const storedInviteSchema = z.object({
  id: z.string().min(1).max(64),
  codeHash: hashSchema,
  role: roleSchema,
  /** The person who joins with it may create more teams on this hub. */
  owner: z.boolean().default(false),
  createdAt: z.number(),
  expiresAt: z.number(),
  /** Member id of the admin who made it; null for the hub's own CLI. */
  createdBy: z.string().nullable().default(null),
  note: z.string().max(200).nullable().default(null),
});
export type StoredInvite = z.infer<typeof storedInviteSchema>;

export const storedTeamSchema = z.object({
  id: memberIdSchema,
  name: z.string().min(1).max(120),
  createdAt: z.number(),
  members: z.array(storedMemberSchema),
  invites: z.array(storedInviteSchema).default([]),
});
export type StoredTeam = z.infer<typeof storedTeamSchema>;

export const hubStateSchema = z.object({
  version: z.literal(2),
  teams: z.array(storedTeamSchema),
});
export type HubState = z.infer<typeof hubStateSchema>;

/** The first hub kept one team: its name and members. */
const hubStateV1Schema = z.object({
  version: z.literal(1),
  name: z.string().min(1).max(120),
  members: z.array(storedMemberSchema),
});

/** Read a state file of any version; a one-team file becomes one team. */
export function parseHubState(raw: unknown, now = Date.now()): HubState {
  const v1 = hubStateV1Schema.safeParse(raw);
  if (v1.success) {
    return {
      version: 2,
      teams: [{ id: slugifyMemberId(v1.data.name), name: v1.data.name, createdAt: now, members: v1.data.members, invites: [] }],
    };
  }
  return hubStateSchema.parse(raw);
}

export interface HubStore {
  load(): Promise<HubState | null>;
  save(state: HubState): Promise<void>;
  /** Run a load-modify-save edit with no other editor (other processes too). */
  exclusive?<T>(edit: () => Promise<T>): Promise<T>;
}

const editQueues = new WeakMap<HubStore, Promise<unknown>>();

/** Edits are load-modify-save: one at a time per store (and per file). */
function editStore<T>(store: HubStore, edit: () => Promise<T>): Promise<T> {
  const previous = editQueues.get(store) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => (store.exclusive === undefined ? edit() : store.exclusive(edit)));
  editQueues.set(store, run);
  return run;
}

/** Load, change and save the state in one exclusive edit. A throw saves nothing. */
function editState<T>(store: HubStore, change: (state: HubState) => T): Promise<T> {
  return editStore(store, async () => {
    const state = (await store.load()) ?? emptyHubState();
    const result = change(state);
    await store.save(state);
    return result;
  });
}

export function emptyHubState(): HubState {
  return { version: 2, teams: [] };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newMemberToken(): string {
  return `tm_${randomBytes(24).toString("base64url")}`;
}

function newInviteSecret(): string {
  return `inv_${randomBytes(18).toString("base64url")}`;
}

const CYRILLIC: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya", і: "i", ї: "yi", є: "ye", ґ: "g", ў: "u",
};

/**
 * Turn a display name into an id: "Alice Smith" -> "alice-smith",
 * "Иван" -> "ivan". A name with nothing to spell in Latin letters gets an id
 * from its hash, so two such names never share one.
 */
export function slugifyMemberId(name: string): string {
  const slug = name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\u0400-\u04ff]/gu, (letter) => CYRILLIC[letter] ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/gu, "");
  return slug === "" ? `member-${hashToken(name.trim()).slice(0, 6)}` : slug;
}

function uniqueId(taken: Iterable<string>, name: string): string {
  const base = slugifyMemberId(name);
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

function sameName(a: string, b: string): boolean {
  return a.trim().normalize("NFC").toLowerCase() === b.trim().normalize("NFC").toLowerCase();
}

function cleanName(name: string, what: string): string {
  const trimmed = name.trim();
  if (trimmed === "") throw new HubStoreError("bad_request", `${what} must not be empty`);
  return trimmed.slice(0, 120);
}

export class MemoryHubStore implements HubStore {
  private state: HubState | null;
  constructor(initial: unknown = null) {
    this.state = initial === null ? null : parseHubState(structuredClone(initial));
  }
  async load(): Promise<HubState | null> {
    return this.state === null ? null : structuredClone(this.state);
  }
  async save(state: HubState): Promise<void> {
    this.state = structuredClone(state);
  }
}

/** A JSON file, written atomically (temp file + rename), mode 0600. */
export class FileHubStore implements HubStore {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<HubState | null> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return parseHubState(JSON.parse(text));
  }

  async save(state: HubState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(temp, this.path);
  }

  /** A lock file next to hub.json keeps the hub and its CLI apart. */
  async exclusive<T>(edit: () => Promise<T>): Promise<T> {
    const lock = `${this.path}.lock`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await (await open(lock, "wx", 0o600)).close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const age = await stat(lock).then((info) => Date.now() - info.mtimeMs, () => 0);
        if (age > 10_000) await rm(lock, { force: true }); // left by a crashed run
        if (attempt > 400) throw new Error(`${lock} is held by another process`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      return await edit();
    } finally {
      await rm(lock, { force: true });
    }
  }
}

/** A refused team edit; `code` travels to the member who asked. */
export class HubStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "HubStoreError";
  }
}

export class MemberExistsError extends HubStoreError {
  readonly memberId: string;

  constructor(memberId: string, name: string) {
    super(
      "member_exists",
      `${name} is already a member (${memberId}). Re-issue their token instead (it replaces the old one), or pick another name.`,
    );
    this.name = "MemberExistsError";
    this.memberId = memberId;
  }
}

/**
 * Find a team by id or name. Without a reference the hub's only team is
 * meant; with several teams the caller has to say which.
 */
export function findTeam(state: HubState, ref?: string | null): StoredTeam {
  if (ref === undefined || ref === null || ref === "") {
    if (state.teams.length === 1) return state.teams[0]!;
    throw new HubStoreError(
      "team_not_found",
      state.teams.length === 0
        ? "This hub has no teams yet"
        : `Say which team: ${state.teams.map((team) => team.id).join(", ")}`,
    );
  }
  const team =
    state.teams.find((candidate) => candidate.id === ref) ??
    state.teams.find((candidate) => sameName(candidate.name, ref));
  if (team === undefined) throw new HubStoreError("team_not_found", `No team ${ref}`);
  return team;
}

function findMember(team: StoredTeam, id: string): StoredMember {
  const member = team.members.find((candidate) => candidate.id === id);
  if (member === undefined) throw new HubStoreError("member_not_found", `No member ${id} in ${team.name}`);
  return member;
}

/** Invites that still work. */
export function liveInvites(team: StoredTeam, now = Date.now()): StoredInvite[] {
  return team.invites.filter((invite) => invite.expiresAt > now);
}

function createTeamIn(state: HubState, name: string, now: number): StoredTeam {
  const teamName = cleanName(name, "Team name");
  const team: StoredTeam = {
    id: uniqueId(state.teams.map((candidate) => candidate.id), teamName),
    name: teamName,
    createdAt: now,
    members: [],
    invites: [],
  };
  state.teams.push(team);
  return team;
}

function addMemberTo(
  team: StoredTeam,
  name: string,
  options: { role: Role; owner: boolean; now: number },
): { member: StoredMember; token: string } {
  const token = newMemberToken();
  const member: StoredMember = {
    id: uniqueId(team.members.map((candidate) => candidate.id), name),
    name: cleanName(name, "Member name"),
    tokenHash: hashToken(token),
    role: options.role,
    owner: options.owner,
    createdAt: options.now,
    lastSeenAt: null,
  };
  team.members.push(member);
  return { member, token };
}

export function createTeam(store: HubStore, name: string, options: { now?: number } = {}): Promise<StoredTeam> {
  return editState(store, (state) => createTeamIn(state, name, options.now ?? Date.now()));
}

/** A new team with its creator as admin; the creator may make more teams. */
export function createTeamWithAdmin(
  store: HubStore,
  teamName: string,
  adminName: string,
  options: { now?: number } = {},
): Promise<{ team: StoredTeam; member: StoredMember; token: string }> {
  return editState(store, (state) => {
    const now = options.now ?? Date.now();
    const team = createTeamIn(state, teamName, now);
    const { member, token } = addMemberTo(team, adminName, { role: "admin", owner: true, now });
    return { team, member, token };
  });
}

/**
 * Add a member directly and hand back their token (scripts and tests; people
 * join with invite codes). A name that is already a member fails unless
 * `reissue` is set: then that member gets a fresh token and keeps their id,
 * so teammates' copies of their threads stay the same. Without a team on the
 * hub, one named `teamName` is made.
 */
export function addMember(
  store: HubStore,
  name: string,
  options: { team?: string; teamName?: string; role?: Role; owner?: boolean; reissue?: boolean; now?: number } = {},
): Promise<{ team: StoredTeam; member: StoredMember; token: string; reissued: boolean }> {
  return editState(store, (state) => {
    const now = options.now ?? Date.now();
    const team =
      state.teams.length === 0 && options.team === undefined
        ? createTeamIn(state, options.teamName ?? "team", now)
        : findTeam(state, options.team);
    const wanted = cleanName(name, "Member name");
    const existing = team.members.find((candidate) => sameName(candidate.name, wanted));
    if (existing !== undefined) {
      if (options.reissue !== true) throw new MemberExistsError(existing.id, existing.name);
      const token = newMemberToken();
      existing.tokenHash = hashToken(token);
      if (options.role !== undefined) existing.role = options.role;
      return { team, member: existing, token, reissued: true };
    }
    const { member, token } = addMemberTo(team, wanted, {
      role: options.role ?? "member",
      owner: options.owner ?? false,
      now,
    });
    return { team, member, token, reissued: false };
  });
}

/** The old name of addMember. */
export const inviteMember = addMember;

/** A single-use invite. Only its hash is kept: show the secret now or never. */
export function createInvite(
  store: HubStore,
  options: {
    team?: string;
    role?: Role;
    owner?: boolean;
    createdBy?: string | null;
    note?: string | null;
    ttlMs?: number;
    now?: number;
  } = {},
): Promise<{ team: StoredTeam; invite: StoredInvite; secret: string }> {
  return editState(store, (state) => {
    const now = options.now ?? Date.now();
    const team = findTeam(state, options.team);
    team.invites = liveInvites(team, now);
    const secret = newInviteSecret();
    const invite: StoredInvite = {
      id: `i${randomBytes(5).toString("hex")}`,
      codeHash: hashToken(secret),
      role: options.role ?? "member",
      owner: options.owner ?? false,
      createdAt: now,
      expiresAt: now + (options.ttlMs ?? INVITE_TTL_MS),
      createdBy: options.createdBy ?? null,
      note: options.note?.trim().slice(0, 200) || null,
    };
    team.invites.push(invite);
    return { team, invite, secret };
  });
}

/** Join a team with an invite secret. The invite is used up. */
export function redeemInvite(
  store: HubStore,
  secret: string,
  name: string,
  options: { now?: number } = {},
): Promise<{ team: StoredTeam; member: StoredMember; token: string }> {
  return editState(store, (state) => {
    const now = options.now ?? Date.now();
    const codeHash = hashToken(secret.trim());
    for (const team of state.teams) {
      const invite = team.invites.find((candidate) => candidate.codeHash === codeHash);
      if (invite === undefined) continue;
      if (invite.expiresAt <= now) break;
      const wanted = cleanName(name, "Your name");
      const taken = team.members.find((candidate) => sameName(candidate.name, wanted));
      if (taken !== undefined) {
        throw new HubStoreError("name_taken", `Someone in ${team.name} is already called ${taken.name}. Pick another name.`);
      }
      team.invites = team.invites.filter((candidate) => candidate !== invite);
      const { member, token } = addMemberTo(team, wanted, { role: invite.role, owner: invite.owner, now });
      return { team, member, token };
    }
    throw new HubStoreError("invite_invalid", "This invite code is unknown, used or expired. Ask for a new one.");
  });
}

export function revokeInvite(store: HubStore, team: string | undefined, inviteId: string): Promise<boolean> {
  return editState(store, (state) => {
    const found = findTeam(state, team);
    const before = found.invites.length;
    found.invites = found.invites.filter((invite) => invite.id !== inviteId);
    return found.invites.length !== before;
  });
}

export function removeMember(store: HubStore, id: string, team?: string): Promise<boolean> {
  return editState(store, (state) => {
    if (state.teams.length === 0) return false;
    const found = findTeam(state, team);
    const before = found.members.length;
    found.members = found.members.filter((member) => member.id !== id);
    return found.members.length !== before;
  });
}

function admins(team: StoredTeam): StoredMember[] {
  return team.members.filter((member) => member.role === "admin");
}

export function setMemberRole(store: HubStore, team: string | undefined, id: string, role: Role): Promise<StoredMember> {
  return editState(store, (state) => {
    const found = findTeam(state, team);
    const member = findMember(found, id);
    if (member.role === "admin" && role !== "admin" && admins(found).length === 1) {
      throw new HubStoreError("last_admin", `${member.name} is the only admin of ${found.name}. Make someone else an admin first.`);
    }
    member.role = role;
    return member;
  });
}

/**
 * A member leaves. The last admin cannot leave while others stay; the last
 * member takes the team with them.
 */
export function leaveTeam(store: HubStore, team: string, id: string): Promise<{ deleted: boolean }> {
  return editState(store, (state) => {
    const found = findTeam(state, team);
    const member = findMember(found, id);
    const others = found.members.filter((candidate) => candidate !== member);
    if (others.length === 0) {
      state.teams = state.teams.filter((candidate) => candidate !== found);
      return { deleted: true };
    }
    if (member.role === "admin" && admins(found).length === 1) {
      throw new HubStoreError(
        "last_admin",
        `You are the only admin of ${found.name}. Make someone else an admin, or delete the team.`,
      );
    }
    found.members = others;
    return { deleted: false };
  });
}

export function deleteTeam(store: HubStore, team: string): Promise<boolean> {
  return editState(store, (state) => {
    const found = findTeam(state, team);
    state.teams = state.teams.filter((candidate) => candidate !== found);
    return true;
  });
}

export function renameTeam(store: HubStore, team: string, name: string): Promise<StoredTeam> {
  return editState(store, (state) => {
    const found = findTeam(state, team);
    found.name = cleanName(name, "Team name");
    return found;
  });
}

/** Issue a fresh token for an existing member; the old one stops working. */
export function rotateMemberToken(store: HubStore, id: string, team?: string): Promise<string | null> {
  return editState(store, (state) => {
    if (state.teams.length === 0) return null;
    const member = findTeam(state, team).members.find((candidate) => candidate.id === id);
    if (member === undefined) return null;
    const token = newMemberToken();
    member.tokenHash = hashToken(token);
    return token;
  });
}
