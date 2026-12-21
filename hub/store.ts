// Members and their tokens. The hub keeps only a SHA-256 of each token, so a
// leaked state file does not leak credentials.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { memberIdSchema } from "./protocol.ts";

export const storedMemberSchema = z.object({
  id: memberIdSchema,
  name: z.string().min(1).max(120),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/u),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable().default(null),
});
export type StoredMember = z.infer<typeof storedMemberSchema>;

export const hubStateSchema = z.object({
  version: z.literal(1),
  name: z.string().min(1).max(120),
  members: z.array(storedMemberSchema),
});
export type HubState = z.infer<typeof hubStateSchema>;

export interface HubStore {
  load(): Promise<HubState | null>;
  save(state: HubState): Promise<void>;
  /** Run a load-modify-save edit with no other editor (other processes too). */
  exclusive?<T>(edit: () => Promise<T>): Promise<T>;
}

const editQueues = new WeakMap<HubStore, Promise<unknown>>();

/** Member edits are load-modify-save: one at a time per store (and per file). */
function editStore<T>(store: HubStore, edit: () => Promise<T>): Promise<T> {
  const previous = editQueues.get(store) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => (store.exclusive === undefined ? edit() : store.exclusive(edit)));
  editQueues.set(store, run);
  return run;
}

export function emptyHubState(name = "team"): HubState {
  return { version: 1, name, members: [] };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newMemberToken(): string {
  return `tm_${randomBytes(24).toString("base64url")}`;
}

const CYRILLIC: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya", і: "i", ї: "yi", є: "ye", ґ: "g", ў: "u",
};

/**
 * Turn a display name into a member id: "Alice Smith" -> "alice-smith",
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

export function uniqueMemberId(state: HubState, name: string): string {
  const base = slugifyMemberId(name);
  const taken = new Set(state.members.map((member) => member.id));
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export class MemoryHubStore implements HubStore {
  private state: HubState | null;
  constructor(initial: HubState | null = null) {
    this.state = initial === null ? null : structuredClone(initial);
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
    return hubStateSchema.parse(JSON.parse(text));
  }

  async save(state: HubState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(temp, this.path);
  }

  /** A lock file next to hub.json keeps two `multiplayer-hub invite` runs apart. */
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

export class MemberExistsError extends Error {
  readonly code = "member_exists";
  readonly memberId: string;

  constructor(memberId: string, name: string) {
    super(
      `${name} is already a member (${memberId}). Re-issue their token instead (it replaces the old one), or pick another name.`,
    );
    this.name = "MemberExistsError";
    this.memberId = memberId;
  }
}

/**
 * Member administration. Inviting a name that is already a member fails unless `reissue` is set,
 * in which case that member gets a fresh token (and keeps their id, so
 * teammates' mirrors of their threads stay the same).
 */
export async function inviteMember(
  store: HubStore,
  name: string,
  options: { reissue?: boolean; now?: number } = {},
): Promise<{ member: StoredMember; token: string; reissued: boolean }> {
  return editStore(store, () => inviteMemberNow(store, name, options));
}

async function inviteMemberNow(
  store: HubStore,
  name: string,
  options: { reissue?: boolean; now?: number },
): Promise<{ member: StoredMember; token: string; reissued: boolean }> {
  const trimmed = name.trim();
  if (trimmed === "") throw new Error("Member name must not be empty");
  const state = (await store.load()) ?? emptyHubState();
  const now = options.now ?? Date.now();
  const token = newMemberToken();
  const wanted = trimmed.normalize("NFC").toLowerCase();
  const existing = state.members.find((candidate) => candidate.name.normalize("NFC").toLowerCase() === wanted);
  if (existing !== undefined) {
    if (options.reissue !== true) throw new MemberExistsError(existing.id, existing.name);
    existing.tokenHash = hashToken(token);
    await store.save(state);
    return { member: existing, token, reissued: true };
  }
  const member: StoredMember = {
    id: uniqueMemberId(state, trimmed),
    name: trimmed.slice(0, 120),
    tokenHash: hashToken(token),
    createdAt: now,
    lastSeenAt: null,
  };
  state.members.push(member);
  await store.save(state);
  return { member, token, reissued: false };
}

export function removeMember(store: HubStore, id: string): Promise<boolean> {
  return editStore(store, () => removeMemberNow(store, id));
}

async function removeMemberNow(store: HubStore, id: string): Promise<boolean> {
  const state = await store.load();
  if (state === null) return false;
  const remaining = state.members.filter((member) => member.id !== id);
  if (remaining.length === state.members.length) return false;
  await store.save({ ...state, members: remaining });
  return true;
}

/** Issue a fresh token for an existing member; the old one stops working. */
export function rotateMemberToken(store: HubStore, id: string): Promise<string | null> {
  return editStore(store, () => rotateMemberTokenNow(store, id));
}

async function rotateMemberTokenNow(store: HubStore, id: string): Promise<string | null> {
  const state = await store.load();
  const member = state?.members.find((candidate) => candidate.id === id);
  if (state === null || state === undefined || member === undefined) {
    return null;
  }
  const token = newMemberToken();
  member.tokenHash = hashToken(token);
  await store.save(state);
  return token;
}
