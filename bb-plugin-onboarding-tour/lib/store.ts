// Whether the tour is open. A tiny external store: while the tour is closed
// nothing changes here, so the overlay host never re-renders.

export type TourSource = "auto" | "button";

export interface TourState {
  open: boolean;
  source: TourSource | null;
  /** Grows with each start, so a replay remounts the tour from step one. */
  run: number;
}

type Listener = () => void;

export function createTourStore() {
  let state: TourState = { open: false, source: null, run: 0 };
  const listeners = new Set<Listener>();
  const set = (next: TourState) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    getState: () => state,
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start(source: TourSource) {
      if (state.open && source === "auto") return;
      set({ open: true, source, run: state.run + 1 });
    },
    close() {
      if (!state.open) return;
      set({ open: false, source: null, run: state.run });
    },
  };
}

export type TourStore = ReturnType<typeof createTourStore>;

export const tourStore = createTourStore();
