// Meetup — the public search page carries its results as JSON (Apollo state).
// Many groups only mirror an event that lives on Luma: such an event names
// its Luma page, the Luma event is read too, and the two are folded into one.
import { addDays, countryCode, localDate, lumaLinks, pageKey, type RawEvent } from "../model";
import { isRateLimit, lumaEvent } from "./luma";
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

/** Luma originals read in one run. */
const LUMA_MAX = 20;

/** [location slug, keywords, online only]. An empty keyword is the city's general feed. */
const SEARCHES: Array<[string, string, boolean?]> = [
  ["de--Bremen", ""],
  ["de--Bremen", "AI"],
  ["de--Hamburg", "machine learning"],
  ["de--Hamburg", "AI"],
  ["de--Hamburg", "hackathon"],
  ["de--Hannover", "AI"],
  // Online events on the user's topics, from groups anywhere.
  ["de--Bremen", "LLM", true],
  ["de--Bremen", "diffusion models", true],
  ["de--Bremen", "machine learning paper", true],
];

export function parseMeetup(html: string, searchCity?: string, onlineOnly = false): RawEvent[] {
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
    // The city searches are about places to go to; online events come from their own searches.
    if (online !== onlineOnly) continue;
    const fee = event.feeSettings?.amount;
    out.push({
      key: `meetup:${event.id}`,
      source: "meetup",
      url: event.eventUrl,
      title: event.title.trim().slice(0, 240),
      start: new Date(event.dateTime).toISOString(),
      end: event.endTime ? new Date(event.endTime).toISOString() : undefined,
      city: online ? undefined : (venue?.city ?? searchCity),
      country: online ? undefined : (countryCode(venue?.country) ?? (venue?.city ? undefined : "DE")),
      venue: clip(venue?.name, 160),
      online,
      host: clip(group?.name, 120),
      free: typeof fee === "number" ? fee === 0 : event.feeSettings === null ? true : undefined,
      price: typeof fee === "number" && fee > 0 ? `${fee} ${event.feeSettings?.currency ?? "EUR"}` : undefined,
      guests: event.rsvps?.totalCount ?? undefined,
      description: clip(event.description?.replace(/[*_#>`]/g, ""), 500),
      sameAs: lumaLinks(event.description).length ? lumaLinks(event.description) : undefined,
    });
  }
  return out;
}

export const meetup: Source = {
  id: "meetup",
  title: "Meetup",
  covers: "Bremen in general; AI, ML and hackathon meetups in Bremen, Hamburg and Hannover; online meetups about LLMs, diffusion models and ML papers",
  async fetch(ctx: SourceCtx) {
    const found = new Map<string, RawEvent>();
    for (const [location, keywords, onlineOnly] of SEARCHES) {
      const query = new URLSearchParams({ location, source: "EVENTS", ...(keywords ? { keywords } : {}), ...(onlineOnly ? { eventType: "online" } : {}) });
      try {
        for (const event of parseMeetup(await ctx.text(`https://www.meetup.com/find/?${query}`), location.split("--")[1], Boolean(onlineOnly))) found.set(event.key, event);
      } catch (error) {
        ctx.note(`${location} "${keywords}": ${error instanceof Error ? error.message : String(error)}`);
      }
      await ctx.pause(500);
    }
    // The Luma originals of mirrored events, so that the Luma page is the one kept.
    const wanted = new Map<string, RawEvent>();
    for (const event of found.values()) {
      // A mirror folded into its Luma event earlier needs no second request.
      if (ctx.stored(event.key)?.folded) continue;
      for (const link of event.sameAs ?? []) if (!wanted.has(pageKey(link))) wanted.set(pageKey(link), event);
    }
    let read = 0;
    for (const [page, mirror] of wanted) {
      if (read >= LUMA_MAX || ctx.elapsed() > 80_000) break;
      read++;
      try {
        const original = await lumaEvent(ctx, page.split("/").pop() ?? "");
        const day = localDate(mirror.start, mirror.tz);
        // A link to some other event of the group is not a mirror.
        if (original && localDate(original.start, original.tz) >= addDays(day, -1) && localDate(original.start, original.tz) <= addDays(day, 1)) found.set(original.key, original);
      } catch (error) {
        if (isRateLimit(error)) {
          ctx.note("Luma's rate limit: mirrored events stay as Meetup pages until a later run");
          break;
        }
        ctx.note(`Luma page ${page} did not open`);
      }
      await ctx.pause(1000);
    }
    return [...found.values()];
  },
};
