// The host unmounts inactive panel tabs, so panel state lives outside the
// components. Expanded folders, open diff files, the Review selection,
// approvals, and comments are also written to localStorage (per thread) and
// survive reloads; scroll offsets, workspaces, listings, and diffs are kept
// in memory for the session.
export const memory = new Map<string, unknown>();
export const STORAGE_PREFIX = "bb-file-tree:";

export function readStored<T>(key: string, fallback: T): T {
  if (memory.has(key)) return memory.get(key) as T;
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    if (raw !== null) return JSON.parse(raw) as T;
  } catch {
    // Unavailable or corrupt storage: fall back to the default.
  }
  return fallback;
}

export function writeStored(key: string, value: unknown, persist: boolean) {
  memory.set(key, value);
  if (!persist) return;
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // Quota or privacy mode: the in-memory copy still covers tab switches.
  }
}

/** Reads a stored plain object, or `{}` when the value is missing or not an object. */
export function readStoredRecord<T>(key: string): Record<string, T> {
  const stored = readStored<unknown>(key, {});
  return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, T>) : {};
}
