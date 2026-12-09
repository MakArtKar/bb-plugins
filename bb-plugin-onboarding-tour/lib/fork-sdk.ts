// Hooks that only the multiplayer bb has. The published SDK types do not
// list them, so read them from the runtime module and fall back to "no
// people" on a bb without them. The choice is made once, at load, so hook
// order stays the same on every render.
import * as sdkApp from "@get-bb/plugin-sdk/app";

export interface TourPerson {
  readonly id: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly isOwner: boolean;
}

export interface TourPeopleState {
  status: "loading" | "ready" | "error";
  multiplayer: boolean;
  showPeople: boolean;
  people: readonly TourPerson[];
}

interface ForkApp {
  experimental_usePeople?: () => TourPeopleState;
  experimental_useCurrentPerson?: () => TourPerson | null;
}

const fork = sdkApp as unknown as ForkApp;
const NO_PEOPLE: TourPeopleState = { status: "ready", multiplayer: false, showPeople: false, people: [] };

export const usePeople: () => TourPeopleState =
  typeof fork.experimental_usePeople === "function" ? fork.experimental_usePeople : () => NO_PEOPLE;

export const useCurrentPerson: () => TourPerson | null =
  typeof fork.experimental_useCurrentPerson === "function" ? fork.experimental_useCurrentPerson : () => null;
