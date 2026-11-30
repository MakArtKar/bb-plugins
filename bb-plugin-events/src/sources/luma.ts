// Luma (luma.com) — the public discover API. Nearby cities are read in full;
// big German cities only in the AI category; other European hubs only for
// hackathons; the cities of trips in full for the trip's days.
import { addDays, countryCode, daysOf, EUROPE, findCity, type RawEvent } from "../model";
import type { Source, SourceCtx } from "./types";

const API = "https://api.lu.ma/discover/get-paginated-events";
const PAGE = 50;

type Entry = {
  api_id: string;
  event: {
    api_id: string;
    name: string;
    start_at: string;
    end_at?: string | null;
    timezone?: string | null;
    url: string;
    location_type?: string | null;
    geo_address_info?: { city?: string | null; country?: string | null; country_code?: string | null; address?: string | null } | null;
    coordinate?: { latitude: number; longitude: number } | null;
  };
  calendar?: { name?: string | null } | null;
  hosts?: Array<{ name?: string | null }> | null;
  guest_count?: number | null;
  ticket_info?: {
    is_free?: boolean | null;
    is_sold_out?: boolean | null;
    require_approval?: boolean | null;
    price?: { cents?: number | null; currency?: string | null } | null;
  } | null;
};

async function read(ctx: SourceCtx, params: Record<string, string>, pages: number): Promise<Entry[]> {
  const out: Entry[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < pages; i++) {
    const query = new URLSearchParams({ ...params, pagination_limit: String(PAGE), ...(cursor ? { pagination_cursor: cursor } : {}) });
    const body = await ctx.json<{ entries?: Entry[]; has_more?: boolean; next_cursor?: string }>(`${API}?${query}`);
    out.push(...(body.entries ?? []));
    if (!body.has_more || !body.next_cursor) break;
    cursor = body.next_cursor;
    await ctx.pause(400);
  }
  await ctx.pause(400);
  return out;
}

function toEvent(entry: Entry): RawEvent | null {
  const event = entry.event;
  if (!event?.api_id || !event.name || !event.start_at || !event.url) return null;
  const geo = event.geo_address_info ?? {};
  const online = event.location_type !== "offline";
  const ticket = entry.ticket_info ?? {};
  const cents = ticket.price?.cents;
  const calendar = entry.calendar?.name && entry.calendar.name !== "Personal" ? entry.calendar.name : undefined;
  return {
    key: `luma:${event.api_id}`,
    source: "luma",
    url: `https://luma.com/${event.url}`,
    title: event.name.trim().slice(0, 240),
    start: event.start_at,
    end: event.end_at ?? undefined,
    tz: event.timezone ?? undefined,
    city: geo.city ?? undefined,
    country: countryCode(geo.country_code) ?? countryCode(geo.country),
    lat: event.coordinate?.latitude,
    lon: event.coordinate?.longitude,
    online,
    host: (calendar ?? entry.hosts?.[0]?.name ?? undefined)?.slice(0, 120),
    free: ticket.is_free ?? undefined,
    price: typeof cents === "number" && cents > 0 ? `${Math.round(cents / 100)} ${(ticket.price?.currency ?? "eur").toUpperCase()}` : undefined,
    approval: ticket.require_approval ?? undefined,
    soldOut: ticket.is_sold_out ?? undefined,
    guests: typeof entry.guest_count === "number" ? entry.guest_count : undefined,
  };
}

const at = (name: string) => {
  const city = findCity(name);
  if (!city) throw new Error(`no city ${name}`);
  return { latitude: String(city.lat), longitude: String(city.lon) };
};

export const luma: Source = {
  id: "luma",
  title: "Luma",
  covers: "everything near home and in trip cities; AI events in big German cities; hackathons in European hubs",
  async fetch(ctx) {
    const found = new Map<string, RawEvent>();
    const keep = (entries: Entry[], accept: (event: RawEvent) => boolean = () => true) => {
      for (const entry of entries) {
        const event = toEvent(entry);
        if (!event || found.has(event.key)) continue;
        // The search falls back to the whole world when a city has few matches.
        if (!event.online && event.country && !EUROPE.has(event.country)) continue;
        if (accept(event)) found.set(event.key, event);
      }
    };
    const offline = (event: RawEvent) => !event.online;

    const home = { latitude: String(ctx.home.lat), longitude: String(ctx.home.lon) };
    keep(await read(ctx, home, 2));
    for (const name of ["Hamburg", "Hannover"]) keep(await read(ctx, at(name), 2), offline);
    for (const name of ["Berlin", "München", "Köln", "Frankfurt"]) keep(await read(ctx, { ...at(name), discover_category_api_id: "cat-ai" }, 1), offline);
    keep(await read(ctx, { ...home, query: "hackathon" }, 1));
    for (const name of ["Berlin", "München", "Amsterdam", "Paris", "London", "Zürich", "Copenhagen"]) {
      keep(await read(ctx, { ...at(name), query: "hackathon" }, 1), offline);
    }
    for (const trip of ctx.trips) {
      const city = findCity(trip.city);
      const lat = trip.lat ?? city?.lat;
      const lon = trip.lon ?? city?.lon;
      if (lat === undefined || lon === undefined) {
        ctx.note(`trip ${trip.city}: no coordinates, skipped`);
        continue;
      }
      // Results come in date order, so a trip far ahead is beyond these pages.
      if (trip.from > addDays(ctx.today, 45)) continue;
      const from = addDays(trip.from, -1);
      const to = addDays(trip.to, 1);
      keep(await read(ctx, { latitude: String(lat), longitude: String(lon) }, 4), (event) => {
        const days = daysOf(event);
        return !event.online && days.from <= to && days.to >= from;
      });
    }
    return [...found.values()];
  },
};

