// Meetup — the public search page carries its results as JSON (Apollo state).
import { countryCode, type RawEvent } from "../model";
import { clip, type Source, type SourceCtx } from "./types";

type Ref = { __ref: string };
type Venue = { name?: string | null; address?: string | null; city?: string | null; country?: string | null };
type MeetupEvent = {
  id?: string;
  title?: string | null;
  dateTime?: string | null;
  endTime?: string | null;
  eventUrl?: string | null;
  eventType?: string | null;
  description?: string | null;
  feeSettings?: { amount?: number | null; currency?: string | null } | null;
  venue?: Venue | Ref | null;
  group?: { name?: string | null } | Ref | null;
  rsvps?: { totalCount?: number | null } | null;
};

/** [location slug, keywords]. An empty keyword is the city's general feed. */
const SEARCHES: Array<[string, string]> = [
  ["de--Bremen", ""],
  ["de--Bremen", "AI"],
  ["de--Hamburg", "machine learning"],
  ["de--Hamburg", "AI"],
  ["de--Hamburg", "hackathon"],
  ["de--Hannover", "AI"],
];

export function parseMeetup(html: string, searchCity?: string): RawEvent[] {
  const match = /<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s.exec(html);
  if (!match) return [];
  const state = (JSON.parse(match[1]!) as { props?: { pageProps?: { __APOLLO_STATE__?: Record<string, unknown> } } }).props?.pageProps?.__APOLLO_STATE__ ?? {};
  const deref = <T>(value: T | Ref | null | undefined): T | undefined =>
    value && typeof value === "object" && "__ref" in value ? (state[(value as Ref).__ref] as T | undefined) : ((value ?? undefined) as T | undefined);
  const out: RawEvent[] = [];
  for (const [key, value] of Object.entries(state)) {
    if (!key.startsWith("Event:")) continue;
    const event = value as MeetupEvent;
    if (!event.title || !event.eventUrl || !event.dateTime || !event.id) continue;
    const venue = deref<Venue>(event.venue);
    const group = deref<{ name?: string | null }>(event.group);
    const online = event.eventType === "ONLINE";
    // Online meetups come from anywhere and are rarely worth a slot in the feed.
    if (online) continue;
    const fee = event.feeSettings?.amount;
    out.push({
      key: `meetup:${event.id}`,
      source: "meetup",
      url: event.eventUrl,
      title: event.title.trim().slice(0, 240),
      start: new Date(event.dateTime).toISOString(),
      end: event.endTime ? new Date(event.endTime).toISOString() : undefined,
      city: venue?.city ?? searchCity,
      country: countryCode(venue?.country) ?? (venue?.city ? undefined : "DE"),
      venue: clip(venue?.name, 160),
      online,
      host: clip(group?.name, 120),
      free: typeof fee === "number" ? fee === 0 : event.feeSettings === null ? true : undefined,
      price: typeof fee === "number" && fee > 0 ? `${fee} ${event.feeSettings?.currency ?? "EUR"}` : undefined,
      guests: event.rsvps?.totalCount ?? undefined,
      description: clip(event.description?.replace(/[*_#>`]/g, ""), 500),
    });
  }
  return out;
}

export const meetup: Source = {
  id: "meetup",
  title: "Meetup",
  covers: "Bremen in general; AI, ML and hackathon meetups in Bremen, Hamburg and Hannover",
  async fetch(ctx: SourceCtx) {
    const found = new Map<string, RawEvent>();
    for (const [location, keywords] of SEARCHES) {
      const query = new URLSearchParams({ location, source: "EVENTS", ...(keywords ? { keywords } : {}) });
      try {
        for (const event of parseMeetup(await ctx.text(`https://www.meetup.com/find/?${query}`), location.split("--")[1])) found.set(event.key, event);
      } catch (error) {
        ctx.note(`${location} "${keywords}": ${error instanceof Error ? error.message : String(error)}`);
      }
      await ctx.pause(500);
    }
    return [...found.values()];
  },
};
