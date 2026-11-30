// What a source gets and returns. A source is one site or API; it returns the
// events it sees now and never touches storage.
import type { Calendar, Home, RawEvent, Trip } from "../model";

export type SourceCtx = {
  now: Date;
  /** Today in the home time zone. */
  today: string;
  home: Home;
  /** Trips that are not over. */
  trips: readonly Trip[];
  /** Organisers' calendars the user follows. */
  calendars: readonly Calendar[];
  signal: AbortSignal;
  json<T = unknown>(url: string, init?: RequestInit): Promise<T>;
  text(url: string, init?: RequestInit): Promise<string>;
  /** Wait between requests to one site. */
  pause(ms: number): Promise<void>;
  /** Something worth a line in the fetch report (a skipped page, a parse miss). */
  note(message: string): void;
  /** What storage already holds for a source key: enough to skip work that is done. */
  stored(key: string): { description?: string; score?: number; /** A duplicate folded into another event. */ folded?: boolean } | undefined;
  /** Milliseconds since this source started. */
  elapsed(): number;
  /** Stored events of a source that the user saved or goes to and that still have no description. */
  lacking(source: string): Array<{ key: string; url: string }>;
};

export type Source = {
  id: string;
  title: string;
  /** What it covers, for `bb events sources`. */
  covers: string;
  fetch(ctx: SourceCtx): Promise<RawEvent[]>;
};

export const clip = (text: string | null | undefined, max: number): string | undefined => {
  const value = text?.replace(/\s+/g, " ").trim();
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
