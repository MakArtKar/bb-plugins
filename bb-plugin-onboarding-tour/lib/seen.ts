// Has this person seen the tour? Stored per person on the server (plugin KV,
// through the `state` and `mark_seen` RPCs, which key it by the person the
// request acts for). When the server knows no person (multiplayer off, or an
// older bb), the browser's localStorage keeps it instead.

export const LOCAL_SEEN_KEY = "bb-onboarding-tour:seen";

export interface SeenState {
  /** The person the server keyed the answer by; null when it knows none. */
  personId: string | null;
  seen: boolean;
  /** The `autoStart` plugin setting. */
  autoStart: boolean;
}

export interface SeenRpc {
  state(): Promise<SeenState>;
  markSeen(): Promise<unknown>;
}

export type SeenStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type AutoStartDecision =
  | { start: true; personId: string | null }
  | { start: false; reason: "seen" | "disabled" | "unavailable" };

function localSeen(storage: SeenStorage | null): boolean {
  try {
    return storage?.getItem(LOCAL_SEEN_KEY) != null;
  } catch {
    return false;
  }
}

/**
 * Whether to start the tour by itself. A failed RPC (bb unreachable, the
 * person still waiting for approval, an old server) never starts it.
 */
export async function decideAutoStart(rpc: SeenRpc, storage: SeenStorage | null): Promise<AutoStartDecision> {
  let state: SeenState;
  try {
    state = await rpc.state();
  } catch {
    return { start: false, reason: "unavailable" };
  }
  if (!state.autoStart) return { start: false, reason: "disabled" };
  if (state.personId !== null) {
    return state.seen ? { start: false, reason: "seen" } : { start: true, personId: state.personId };
  }
  return localSeen(storage) ? { start: false, reason: "seen" } : { start: true, personId: null };
}

/** Remember that the tour ran, on the server for a known person and locally always. */
export async function markSeen(rpc: SeenRpc, storage: SeenStorage | null, personId: string | null): Promise<void> {
  try {
    storage?.setItem(LOCAL_SEEN_KEY, new Date().toISOString());
  } catch {
    // Storage disabled: the server copy is enough for a known person.
  }
  if (personId === null) return;
  try {
    await rpc.markSeen();
  } catch {
    // The next visit may show the tour again; better than losing the button.
  }
}

/** KV key for one person's seen record on the server. */
export function seenKey(personId: string): string {
  return `seen:${personId}`;
}
