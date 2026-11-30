// Major League Hacking — the season page carries its events as JSON.
import { countryCode, EUROPE, type RawEvent } from "../model";
import { clip, type Source, type SourceCtx } from "./types";

type MlhEvent = {
  id: string;
  name: string;
  startsAt?: string | null;
  endsAt?: string | null;
  url?: string | null;
  websiteUrl?: string | null;
  location?: string | null;
  formatType?: string | null;
  venueAddress?: { city?: string | null; country?: string | null } | null;
};

const unescapeHtml = (text: string) => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export function parseMlh(html: string): RawEvent[] {
  const match = /data-page="app" type="application\/json">(.*?)<\/script>/s.exec(html);
  if (!match) return [];
  const page = JSON.parse(unescapeHtml(match[1]!)) as { props?: { upcomingEvents?: MlhEvent[] } };
  const out: RawEvent[] = [];
  for (const event of page.props?.upcomingEvents ?? []) {
    if (!event.id || !event.name || !event.startsAt) continue;
    const online = event.formatType === "digital";
    const country = countryCode(event.venueAddress?.country);
    if (!online && !(country && EUROPE.has(country))) continue;
    const link = event.websiteUrl || (event.url ? `https://www.mlh.com${event.url}` : "");
    if (!/^https?:\/\//.test(link)) continue;
    out.push({
      key: `mlh:${event.id}`,
      source: "mlh",
      url: link,
      title: event.name.trim().slice(0, 240),
      // The page's clock times are placeholders; the days are right.
      start: event.startsAt.slice(0, 10),
      end: event.endsAt?.slice(0, 10),
      city: online ? undefined : (event.venueAddress?.city ?? undefined),
      country,
      venue: online ? undefined : clip(event.location, 160),
      online,
      host: "MLH",
      category: "hackathon",
    });
  }
  return out;
}

export const mlh: Source = {
  id: "mlh",
  title: "MLH",
  covers: "student hackathons of the MLH season: in Europe and online",
  async fetch(ctx: SourceCtx) {
    // A season runs from summer to summer and is named by its second year.
    const season = ctx.now.getUTCMonth() >= 6 ? ctx.now.getUTCFullYear() + 1 : ctx.now.getUTCFullYear();
    const found = new Map<string, RawEvent>();
    for (const query of ["", "?region=EMEA"]) {
      for (const event of parseMlh(await ctx.text(`https://www.mlh.com/seasons/${season}/events${query}`))) found.set(event.key, event);
      await ctx.pause(300);
    }
    return [...found.values()];
  },
};
