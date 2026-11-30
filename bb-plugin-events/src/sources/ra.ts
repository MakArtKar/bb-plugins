// Resident Advisor (ra.co) — club nights. Home, Hamburg, and trip cities.
import { addDays, countryCode, zonedToInstant, type RawEvent } from "../model";
import { clip, type Source, type SourceCtx } from "./types";

const API = "https://ra.co/graphql";
const HEADERS = { "content-type": "application/json", referer: "https://ra.co/events" };

type Listing = {
  event: {
    id: string;
    title: string;
    startTime?: string | null;
    endTime?: string | null;
    contentUrl?: string | null;
    interestedCount?: number | null;
    cost?: string | null;
    pick?: { blurb?: string | null } | null;
    venue?: { name?: string | null; area?: { name?: string | null; country?: { name?: string | null } | null } | null } | null;
    genres?: Array<{ name: string }> | null;
  };
};

const LISTINGS = `query($f:FilterInputDtoInput,$p:Int){eventListings(filters:$f,pageSize:$p,page:1,sort:{listingDate:{order:ASCENDING}}){data{event{id title startTime endTime contentUrl interestedCount cost pick{blurb} venue{name area{name country{name}}} genres{name}}}}}`;

/** Nights kept per city and run, and how many of them count as popular. */
const KEEP = 12;
const POPULAR = 5;

const ZONES: Record<string, string> = { GB: "Europe/London", IE: "Europe/Dublin", PT: "Europe/Lisbon", FI: "Europe/Helsinki", GR: "Europe/Athens", TR: "Europe/Istanbul" };

async function areaId(ctx: SourceCtx, city: string): Promise<string | null> {
  const body = await ctx.json<{ data?: { areas?: Array<{ id: string; name: string }> } }>(API, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ query: "query($t:String){areas(searchTerm:$t){id name}}", variables: { t: city } }),
  });
  const areas = body.data?.areas ?? [];
  return (areas.find((area) => area.name.toLowerCase() === city.toLowerCase()) ?? areas[0])?.id ?? null;
}

function toEvent(listing: Listing): RawEvent | null {
  const event = listing.event;
  if (!event?.id || !event.title || !event.startTime || !event.contentUrl) return null;
  const country = countryCode(event.venue?.area?.country?.name);
  const tz = (country && ZONES[country]) || "Europe/Berlin";
  const cost = event.cost?.trim();
  const tags = (event.genres ?? []).map((genre) => genre.name.slice(0, 40)).slice(0, 5);
  if (event.pick) tags.push("pick");
  return {
    key: `ra:${event.id}`,
    source: "ra",
    url: `https://ra.co${event.contentUrl}`,
    title: event.title.trim().slice(0, 240),
    start: zonedToInstant(event.startTime, tz),
    end: event.endTime ? zonedToInstant(event.endTime, tz) : undefined,
    tz,
    city: event.venue?.area?.name ?? undefined,
    country,
    venue: clip(event.venue?.name, 160),
    online: false,
    price: cost ? clip(/^\d+([.,]\d+)?$/.test(cost) ? `${cost} €` : cost, 40) : undefined,
    guests: event.interestedCount ?? undefined,
    description: clip(event.pick?.blurb, 500),
    tags,
    category: "party",
  };
}

export const ra: Source = {
  id: "ra",
  title: "Resident Advisor",
  covers: "club nights for two weeks ahead at home and in Hamburg, and in trip cities during the trip",
  async fetch(ctx: SourceCtx) {
    const ranges: Array<{ city: string; from: string; to: string; all?: boolean }> = [
      { city: ctx.home.city, from: ctx.today, to: addDays(ctx.today, 14), all: true },
      { city: "Hamburg", from: ctx.today, to: addDays(ctx.today, 14) },
      ...ctx.trips.filter((trip) => trip.from <= addDays(ctx.today, 30)).map((trip) => ({ city: trip.city, from: trip.from < ctx.today ? ctx.today : trip.from, to: trip.to })),
    ];
    const found = new Map<string, RawEvent>();
    const seen = new Set<string>();
    for (const range of ranges) {
      const id = await areaId(ctx, range.city);
      if (!id) {
        ctx.note(`no RA area for ${range.city}`);
        continue;
      }
      if (seen.has(`${id}:${range.from}`)) continue;
      seen.add(`${id}:${range.from}`);
      const body = await ctx.json<{ data?: { eventListings?: { data?: Listing[] } }; errors?: Array<{ message: string }> }>(API, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ query: LISTINGS, variables: { f: { areas: { eq: Number(id) }, listingDate: { gte: range.from, lte: range.to } }, p: 60 } }),
      });
      if (body.errors?.length) throw new Error(body.errors[0]!.message);
      const events = (body.data?.eventListings?.data ?? []).map(toEvent).filter((event): event is RawEvent => event !== null);
      // A big city lists dozens of nights a week: keep the editors' picks and the most followed ones.
      const ranked = [...events].sort((a, b) => (b.guests ?? 0) - (a.guests ?? 0));
      const popular = new Set(ranked.slice(0, POPULAR).filter((event) => (event.guests ?? 0) >= 10).map((event) => event.key));
      const shortlist = new Set(ranked.slice(0, KEEP).map((event) => event.key));
      for (const event of events) {
        const pick = event.tags?.includes("pick");
        if (popular.has(event.key)) event.tags = [...(event.tags ?? []), "popular"];
        if (range.all || pick || shortlist.has(event.key)) found.set(event.key, event);
      }
      await ctx.pause(400);
    }
    return [...found.values()];
  },
};
