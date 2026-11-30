// Luma (luma.com) — the public discover API. Nearby cities are read in full;
// big German cities only in the AI category; other European hubs only for
// hackathons; the cities of trips in full for the trip's days. The list has
// no descriptions: the event's own page is read once per event for that.
import { addDays, autoScore, countryCode, daysOf, EUROPE, findCity, type RawEvent } from "../model";
import { clip, type Source, type SourceCtx } from "./types";

const API = "https://api.lu.ma/discover/get-paginated-events";
const PAGE = 50;
// Luma answers HTTP 429 after about 120 requests a minute. One run makes
// about 25 list requests and at most DETAILS_MAX page requests, paced.
const PAUSE_MS = 600;
const DETAIL_PAUSE_MS = 1000;

/** Luma said "rate limit": ask nothing more in this run. */
export const isRateLimit = (error: unknown) => error instanceof Error && error.message.includes("HTTP 429");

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
  calendar?: { api_id?: string | null; name?: string | null; slug?: string | null } | null;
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
    await ctx.pause(PAUSE_MS);
  }
  await ctx.pause(PAUSE_MS);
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
    calendarId: calendar && entry.calendar?.api_id ? entry.calendar.api_id : undefined,
    calendarName: calendar && entry.calendar?.api_id ? calendar.slice(0, 120) : undefined,
  };
}

type Node = { type?: string; text?: string; content?: Node[] };

/** Luma keeps descriptions as a ProseMirror document. */
function plainText(node: Node | null | undefined): string {
  if (!node || typeof node !== "object") return "";
  const inner = (node.content ?? []).map(plainText).join("");
  const text = (node.text ?? "") + inner;
  return ["paragraph", "heading", "list_item", "bullet_list", "ordered_list"].includes(node.type ?? "") ? `${text} ` : text;
}

type Detail = { kind?: string; data?: Omit<Entry, "api_id"> & { description_mirror?: Node | null } };

/** One event by the last part of its address (`luma.com/<slug>`), with its description; null when the page is not an event. */
export async function lumaEvent(ctx: SourceCtx, slug: string): Promise<RawEvent | null> {
  const detail = await ctx.json<Detail>(`https://api.lu.ma/url?url=${encodeURIComponent(slug)}`);
  if (detail.kind !== "event" || !detail.data?.event) return null;
  const event = toEvent({ ...detail.data, api_id: detail.data.event.api_id });
  if (!event) return null;
  return { ...event, description: clip(plainText(detail.data.description_mirror), 700) };
}

/**
 * The calendar behind an address: `luma.com/<slug>` of a calendar or of one of
 * its events, or a bare slug. Null when there is none (a personal event).
 */
export async function lumaCalendar(ctx: SourceCtx, address: string): Promise<{ id: string; name: string; slug?: string } | null> {
  const slug = address.trim().replace(/^https?:\/\/(www\.)?(lu\.ma|luma\.com)\//, "").replace(/[/?#].*$/, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{1,80}$/.test(slug)) return null;
  const page = await ctx.json<{ data?: { calendar?: { api_id?: string | null; name?: string | null; slug?: string | null } | null } }>(`https://api.lu.ma/url?url=${encodeURIComponent(slug)}`);
  const calendar = page.data?.calendar;
  if (!calendar?.api_id || !calendar.name || calendar.name === "Personal") return null;
  return { id: calendar.api_id, name: calendar.name.slice(0, 120), slug: calendar.slug ?? undefined };
}

/** Followed calendars read in one run. */
const CALENDARS_PER_RUN = 25;

/** Event pages read for descriptions in one run, and how long that may take. */
const DETAILS_MAX = 40;
const DETAILS_UNTIL_MS = 80_000;

const at = (name: string) => {
  const city = findCity(name);
  if (!city) throw new Error(`no city ${name}`);
  return { latitude: String(city.lat), longitude: String(city.lon) };
};

export const luma: Source = {
  id: "luma",
  title: "Luma",
  covers: "everything near home and in trip cities; AI events in big German cities; hackathons in European hubs; every event of the calendars the user follows, online ones too",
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

    // One failed list must not lose the others; a rate limit ends the run early.
    let stopped = false;
    let firstError: string | null = null;
    const list = async (params: Record<string, string>, pages: number, accept?: (event: RawEvent) => boolean) => {
      if (stopped) return;
      try {
        keep(await read(ctx, params, pages), accept);
      } catch (error) {
        firstError ??= error instanceof Error ? error.message : String(error);
        if (isRateLimit(error)) stopped = true;
      }
    };

    const home = { latitude: String(ctx.home.lat), longitude: String(ctx.home.lon) };
    await list(home, 2);
    for (const name of ["Hamburg", "Hannover"]) await list(at(name), 2, offline);
    for (const name of ["Berlin", "München", "Köln", "Frankfurt"]) await list({ ...at(name), discover_category_api_id: "cat-ai" }, 1, offline);
    await list({ ...home, query: "hackathon" }, 1);
    for (const name of ["Berlin", "München", "Amsterdam", "Paris", "London", "Zürich", "Copenhagen"]) await list({ ...at(name), query: "hackathon" }, 1, offline);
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
      await list({ latitude: String(lat), longitude: String(lon) }, 4, (event) => {
        const days = daysOf(event);
        return !event.online && days.from <= to && days.to >= from;
      });
    }
    // Calendars the user follows: every event of theirs, online ones too.
    for (const calendar of ctx.calendars.slice(0, CALENDARS_PER_RUN)) {
      if (stopped) break;
      try {
        const body = await ctx.json<{ entries?: Entry[] }>(`https://api.lu.ma/calendar/get-items?calendar_api_id=${encodeURIComponent(calendar.id)}&period=future&pagination_limit=${PAGE}`);
        for (const entry of body.entries ?? []) {
          const event = toEvent({ ...entry, calendar: entry.calendar ?? { api_id: calendar.id, name: calendar.name } });
          if (!event) continue;
          // A followed organiser's event on another continent is not for the feed.
          if (!event.online && event.country && !EUROPE.has(event.country)) continue;
          const known = found.get(event.key) ?? event;
          found.set(event.key, { ...known, tags: [...new Set([...(known.tags ?? []), "followed"])] });
        }
      } catch (error) {
        firstError ??= error instanceof Error ? error.message : String(error);
        if (isRateLimit(error)) stopped = true;
      }
      await ctx.pause(PAUSE_MS);
    }
    if (ctx.calendars.length > CALENDARS_PER_RUN) ctx.note(`${ctx.calendars.length - CALENDARS_PER_RUN} followed calendars were not read: the limit is ${CALENDARS_PER_RUN} a run`);
    if (firstError) {
      if (found.size === 0) throw new Error(firstError);
      ctx.note(stopped ? "Luma's rate limit cut the lists short; the next run reads the rest" : `some lists failed: ${firstError}`);
    }

    // Descriptions: events the feed shows first, then the rest; never twice.
    const need = [...found.values()].filter((event) => {
      const stored = ctx.stored(event.key);
      return !stored?.description && stored?.score !== 0 && autoScore(event) > 0;
    });
    need.sort((a, b) => Number((ctx.stored(b.key)?.score ?? 0) > 0) - Number((ctx.stored(a.key)?.score ?? 0) > 0));
    let opened = 0;
    let failed = 0;
    // First the user's own events that no list shows (a registration made by hand).
    for (const item of ctx.lacking("luma")) {
      if (stopped || opened >= DETAILS_MAX || failed >= 4 || ctx.elapsed() > DETAILS_UNTIL_MS) break;
      if (found.get(item.key)?.description) continue;
      try {
        const detail = await lumaEvent(ctx, item.url.split("/").pop() ?? "");
        if (detail) found.set(detail.key, detail);
        opened++;
      } catch (error) {
        if (isRateLimit(error)) stopped = true;
        else failed++;
      }
      await ctx.pause(DETAIL_PAUSE_MS);
    }
    for (const event of need) {
      if (stopped || opened >= DETAILS_MAX || failed >= 4 || ctx.elapsed() > DETAILS_UNTIL_MS) break;
      try {
        const detail = await lumaEvent(ctx, event.url.split("/").pop() ?? "");
        if (detail?.description) event.description = detail.description;
        opened++;
      } catch (error) {
        if (isRateLimit(error)) stopped = true;
        else failed++;
      }
      await ctx.pause(DETAIL_PAUSE_MS);
    }
    if (need.length > opened) ctx.note(`${need.length - opened} events have no description yet${stopped ? " (Luma's rate limit)" : ""}; the next runs read them, ${DETAILS_MAX} a run`);
    if (failed) ctx.note(`${failed} event pages did not open`);
    return [...found.values()];
  },
};

