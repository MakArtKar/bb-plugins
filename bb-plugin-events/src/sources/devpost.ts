// Devpost — hackathons. In-person ones in Europe, and the largest online ones
// about ML and AI.
import { cityInText, countryCode, EUROPE, type RawEvent } from "../model";
import { clip, type Source, type SourceCtx } from "./types";

type Hackathon = {
  id: number;
  title: string;
  url: string;
  displayed_location?: { location?: string | null } | null;
  submission_period_dates?: string | null;
  themes?: Array<{ name: string }> | null;
  organization_name?: string | null;
  registrations_count?: number | null;
  invite_only?: boolean | null;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "Nov 29 - Dec 06, 2026", "Nov 26 - 30, 2026", "Dec 20, 2026", "Dec 28, 2026 - Jan 03, 2027". */
export function parsePeriod(text: string): { start: string; end: string } | null {
  const match = /^([A-Za-z]{3})\w* (\d{1,2})(?:, (\d{4}))?(?: - (?:([A-Za-z]{3})\w* )?(\d{1,2}), (\d{4}))?$/.exec(text.trim());
  if (!match) return null;
  const [, mon1, day1, year1, mon2, day2, year2] = match;
  const m1 = MONTHS.indexOf(mon1!.toLowerCase());
  if (m1 < 0) return null;
  const m2 = mon2 ? MONTHS.indexOf(mon2.toLowerCase()) : m1;
  if (m2 < 0) return null;
  const endYear = Number(year2 ?? year1);
  if (!endYear) return null;
  const startYear = year1 ? Number(year1) : m1 > m2 ? endYear - 1 : endYear;
  const iso = (y: number, m: number, d: string) => `${y}-${String(m + 1).padStart(2, "0")}-${d.padStart(2, "0")}`;
  const start = iso(startYear, m1, day1!);
  return { start, end: day2 ? iso(endYear, m2, day2) : start };
}

function toEvent(hackathon: Hackathon, online: boolean): RawEvent | null {
  const period = parsePeriod(hackathon.submission_period_dates ?? "");
  if (!period || !hackathon.url || hackathon.invite_only) return null;
  const place = hackathon.displayed_location?.location ?? "";
  const city = online ? undefined : cityInText(place);
  const country = city?.country ?? countryCode(place.split(",").at(-1));
  return {
    key: `devpost:${hackathon.id}`,
    source: "devpost",
    url: hackathon.url,
    title: hackathon.title.trim().slice(0, 240),
    start: period.start,
    end: period.end,
    city: city?.name,
    country,
    venue: online ? undefined : clip(place, 160),
    online,
    host: clip(hackathon.organization_name, 120),
    guests: hackathon.registrations_count ?? undefined,
    tags: (hackathon.themes ?? []).map((theme) => theme.name.slice(0, 40)).slice(0, 6),
    category: "hackathon",
    deadline: period.end,
    deadlineLabel: "сдача работы",
  };
}

const API = "https://devpost.com/api/hackathons";

export const devpost: Source = {
  id: "devpost",
  title: "Devpost",
  covers: "in-person hackathons in Europe; the largest online ML/AI hackathons",
  async fetch(ctx: SourceCtx) {
    const out: RawEvent[] = [];
    for (const page of [1, 2]) {
      const body = await ctx.json<{ hackathons?: Hackathon[] }>(`${API}?status[]=upcoming&status[]=open&challenge_type[]=in-person&per_page=40&page=${page}`);
      for (const hackathon of body.hackathons ?? []) {
        const event = toEvent(hackathon, false);
        // A venue name without a known European city or country is elsewhere.
        if (event?.country && EUROPE.has(event.country)) out.push(event);
      }
      if ((body.hackathons ?? []).length < 40) break;
      await ctx.pause(300);
    }
    const online = await ctx.json<{ hackathons?: Hackathon[] }>(
      `${API}?status[]=upcoming&status[]=open&challenge_type[]=online&themes[]=${encodeURIComponent("Machine Learning/AI")}&order_by=prize-amount&per_page=15`,
    );
    for (const hackathon of (online.hackathons ?? []).slice(0, 15)) {
      const event = toEvent(hackathon, true);
      if (event) out.push(event);
    }
    return out;
  },
};
