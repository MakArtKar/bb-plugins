// bb-plugin-events — the data model: events, trips, the interest profile, and
// the pure rules on top of them (zones around home, trips, default scores,
// duplicates, the feed's visibility rule, the Telegram digest).
//
// Nothing here touches storage, the network or the DOM, so server.ts, app.tsx
// and the tests share it.
import { z } from "zod";

// --- vocabulary -------------------------------------------------------------

export const CATEGORIES = ["career", "hackathon", "conference", "meetup", "party", "music", "fun", "culture", "sport", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABEL: Record<Category, string> = {
  career: "Career",
  hackathon: "Hackathons",
  conference: "Конференции и школы",
  meetup: "Митапы",
  party: "Parties",
  music: "Концерты и фестивали",
  fun: "Стендап, квизы, игры",
  culture: "Культура и город",
  sport: "Спорт",
  other: "Другое",
};

/** What the user decided about an event. */
export const STATES = ["none", "saved", "going", "hidden"] as const;
export type State = (typeof STATES)[number];

/** Where an event is, seen from home. */
export const ZONES = ["home", "near", "germany", "europe", "world", "online"] as const;
export type Zone = (typeof ZONES)[number];

export const ZONE_LABEL: Record<Zone, string> = {
  home: "Бремен",
  near: "Рядом, до 2 ч",
  germany: "Германия",
  europe: "Европа",
  world: "Мир",
  online: "Онлайн",
};

export const REG_STATUSES = ["requested", "registered", "pending", "waitlist", "declined"] as const;
export type RegStatus = (typeof REG_STATUSES)[number];

export const REG_LABEL: Record<RegStatus, string> = {
  requested: "регистрация: агент работает",
  registered: "зарегистрирован",
  pending: "заявка отправлена",
  waitlist: "лист ожидания",
  declined: "отказ",
};

export class EventsError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

// --- schemas ----------------------------------------------------------------

export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
/** A calendar day (`2026-12-04`, an all-day event) or an instant (`2026-12-04T16:00:00.000Z`). */
export const whenSchema = z.string().refine((value) => isDateOnly(value) || !Number.isNaN(Date.parse(value)), "expected YYYY-MM-DD or an ISO date-time");

/** What a source (or `bb events add`) knows about an event. */
export const rawEventSchema = z.object({
  /** Unique per source, e.g. `luma:evt-abc`. */
  key: z.string().min(3).max(200),
  source: z.string().min(1).max(24),
  url: z.string().url().max(600),
  title: z.string().trim().min(1).max(240),
  start: whenSchema,
  end: whenSchema.optional(),
  /** IANA zone of the venue; times show in it. */
  tz: z.string().max(60).optional(),
  city: z.string().max(80).optional(),
  /** ISO 3166 alpha-2 when known. */
  country: z.string().max(60).optional(),
  venue: z.string().max(160).optional(),
  lat: z.number().optional(),
  lon: z.number().optional(),
  online: z.boolean().default(false),
  host: z.string().max(120).optional(),
  /** Free text: "25 €", "от 15 €". */
  price: z.string().max(40).optional(),
  free: z.boolean().optional(),
  /** The host approves each registration. */
  approval: z.boolean().optional(),
  guests: z.number().int().nonnegative().optional(),
  soldOut: z.boolean().optional(),
  description: z.string().max(700).optional(),
  tags: z.array(z.string().max(40)).max(12).optional(),
  category: z.enum(CATEGORIES).optional(),
  /** Last day to register, apply or submit. */
  deadline: dateSchema.optional(),
  deadlineLabel: z.string().max(60).optional(),
  /** Pages the source itself names as this same event, e.g. the Luma registration link in a Meetup text. */
  sameAs: z.array(z.string().url().max(600)).max(4).optional(),
  /** The organiser's calendar on the source's site (Luma: `cal-…`), which the user can follow. */
  calendarId: z.string().max(60).optional(),
  calendarName: z.string().max(120).optional(),
});
export type RawEvent = z.infer<typeof rawEventSchema>;

export const eventSchema = rawEventSchema.extend({
  /** Short id for the CLI and the UI, e.g. `e4k2p9`. */
  id: z.string(),
  /** Other pages of the same event (another source). */
  alt: z.array(z.string()).max(6).optional(),
  /** Source keys of duplicates folded into this event; a source that lists them again changes nothing. */
  merged: z.array(z.string()).max(12).optional(),
  /** One or two sentences in Russian about what the event is, written at triage. */
  about: z.string().max(320).optional(),
  /** 0 hide · 1 maybe · 2 good · 3 do not miss. Set by triage; absent = not triaged. */
  score: z.number().int().min(0).max(3).optional(),
  /** One line: why this score. */
  why: z.string().max(200).optional(),
  triagedAt: z.string().optional(),
  state: z.enum(STATES).default("none"),
  reg: z
    .object({
      status: z.enum(REG_STATUSES),
      threadId: z.string().optional(),
      note: z.string().max(200).optional(),
      at: z.string(),
      /** Where the status came from: the user's own list on a site, or someone who typed it. */
      by: z.enum(["luma", "agent", "user"]).optional(),
    })
    .optional(),
  firstSeen: z.string(),
  lastSeen: z.string(),
  /** The digest already announced it as new. */
  digestedAt: z.string().optional(),
  /** The digest already reminded about its deadline. */
  remindedAt: z.string().optional(),
});
export type Event = z.infer<typeof eventSchema>;

/** One line of the user's own list of registrations on a site. */
export const registrationSchema = rawEventSchema.omit({ source: true }).extend({ status: z.enum(["registered", "pending", "waitlist", "declined"]) });
export type Registration = z.infer<typeof registrationSchema>;

export const tripSchema = z.object({
  id: z.string(),
  city: z.string().trim().min(1).max(80),
  country: z.string().max(60).optional(),
  lat: z.number().optional(),
  lon: z.number().optional(),
  from: dateSchema,
  to: dateSchema,
  label: z.string().max(80).optional(),
  by: z.enum(["user", "agent"]).default("user"),
});
export type Trip = z.infer<typeof tripSchema>;

export const profileSchema = z.object({
  professional: z.string().max(1500),
  leisure: z.string().max(1500),
  /** What triage learned from the user's saves and hides. */
  notes: z.string().max(1500),
});
export type Profile = z.infer<typeof profileSchema>;

export const homeSchema = z.object({ city: z.string(), country: z.string(), lat: z.number(), lon: z.number() });
export type Home = z.infer<typeof homeSchema>;

export const sourceRunSchema = z.object({
  ok: z.boolean(),
  found: z.number(),
  added: z.number(),
  ms: z.number(),
  error: z.string().optional(),
});
export type SourceRun = z.infer<typeof sourceRunSchema>;

/** An organiser's calendar the user follows: all its events come in, online ones too. */
export const calendarSchema = z.object({
  /** Luma's id, `cal-…`. */
  id: z.string().regex(/^cal-[A-Za-z0-9]+$/, "expected a Luma calendar id (cal-…)"),
  name: z.string().trim().min(1).max(120),
  /** The last part of the calendar's address, `luma.com/<slug>`. */
  slug: z.string().max(80).optional(),
  by: z.enum(["user", "agent"]).default("user"),
  addedAt: z.string(),
});
export type Calendar = z.infer<typeof calendarSchema>;

/** Calendars followed at once; each is one request a run. */
export const CALENDARS_MAX = 40;

export const configSchema = z.object({
  home: homeSchema,
  profile: profileSchema,
  trips: z.array(tripSchema),
  calendars: z.array(calendarSchema).max(CALENDARS_MAX).default([]),
  lastFetch: z.object({ at: z.string(), added: z.number(), sources: z.record(z.string(), sourceRunSchema) }).nullable(),
});
export type Config = z.infer<typeof configSchema>;

export function defaultConfig(): Config {
  return {
    home: { city: "Bremen", country: "DE", lat: 53.0793, lon: 8.8017 },
    profile: {
      professional:
        "PhD student and ML researcher: diffusion models, efficient LLM inference, speculative decoding, distillation. Wants ML/AI hackathons, research meetups and reading groups, conferences, summer schools, lab and company mixers, career events (internships, grants, full-time), startup and VC evenings for researchers. Online events count too when the topic is close: research talks, paper reading groups, lab webinars, online hackathons.",
      leisure:
        "Clubs and parties, concerts and festivals, stand-up, quizzes and board games (Russian-speaking ones too), exhibitions, cinema, markets and city festivals, volleyball and tennis.",
      notes: "",
    },
    trips: [],
    calendars: [],
    lastFetch: null,
  };
}

// --- dates ------------------------------------------------------------------

export const DEFAULT_TZ = "Europe/Berlin";

export function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

const partsCache = new Map<string, Intl.DateTimeFormat>();
function partsOf(instant: Date, tz: string): Record<string, string> {
  let format = partsCache.get(tz);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    } catch {
      return partsOf(instant, DEFAULT_TZ);
    }
    partsCache.set(tz, format);
  }
  const out: Record<string, string> = {};
  for (const part of format.formatToParts(instant)) out[part.type] = part.value;
  return out;
}

/** The calendar day of `when` in `tz`. */
export function localDate(when: string | Date, tz: string = DEFAULT_TZ): string {
  if (typeof when === "string" && isDateOnly(when)) return when;
  const p = partsOf(typeof when === "string" ? new Date(when) : when, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** `17:00` in `tz`, or null for an all-day event. */
export function localTime(when: string, tz: string = DEFAULT_TZ): string | null {
  if (isDateOnly(when)) return null;
  const p = partsOf(new Date(when), tz);
  return `${p.hour}:${p.minute}`;
}

/** A wall-clock time in `tz` (`2026-12-04T22:00`) as an instant. */
export function zonedToInstant(local: string, tz: string = DEFAULT_TZ): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(local);
  if (!match) throw new EventsError(`not a local date-time: ${local}`, "bad_date");
  const [, y, mo, d, h, mi] = match.map(Number) as unknown as [number, number, number, number, number, number];
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wanted;
  // Two rounds settle the offset, also across a DST change.
  for (let i = 0; i < 2; i++) {
    const p = partsOf(new Date(guess), tz);
    const shown = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
    guess += wanted - shown;
  }
  return new Date(guess).toISOString();
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Monday = 1 … Sunday = 7. */
export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
}

const WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
const MONTHS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
export const weekdayName = (date: string) => WEEKDAYS[weekday(date) - 1]!;
export const monthName = (date: string) => MONTHS[Number(date.slice(5, 7)) - 1]!;
/** `4 дек`. */
export const shortDate = (date: string) => `${Number(date.slice(8, 10))} ${monthName(date)}`;
/** `4–6 дек`, `30 ноя – 2 дек`. */
export function dateRange(from: string, to: string): string {
  if (from === to) return shortDate(from);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8, 10))}–${shortDate(to)}`;
  return `${shortDate(from)} – ${shortDate(to)}`;
}

/** `YYYY-MM-DD`, `today`, `tomorrow`, or `+N` days. */
export function resolveDate(input: string, today: string): string {
  const value = input.trim().toLowerCase();
  if (value === "today") return today;
  if (value === "tomorrow") return addDays(today, 1);
  const shift = /^\+(\d{1,3})$/.exec(value);
  if (shift) return addDays(today, Number(shift[1]));
  return dateSchema.parse(value);
}

/** The zone an event's times show in: the venue's, or the home zone for an online event. */
export const zoneOf = (event: Pick<RawEvent, "tz"> & { online?: boolean }) => (event.online ? DEFAULT_TZ : event.tz);

/** First and last calendar day of an event in its own zone (the home zone when it is online). */
export function daysOf(event: Pick<RawEvent, "start" | "end" | "tz"> & { online?: boolean }): { from: string; to: string } {
  const tz = zoneOf(event);
  const from = localDate(event.start, tz);
  let to = event.end ? localDate(event.end, tz) : from;
  // A night that ends the next morning is one day.
  if (event.end && !isDateOnly(event.start) && !isDateOnly(event.end) && Date.parse(event.end) - Date.parse(event.start) < 20 * 3_600_000) to = from;
  return { from, to: to < from ? from : to };
}

// --- places -----------------------------------------------------------------

export type City = { name: string; aliases?: string[]; country: string; lat: number; lon: number; /** Minutes by train from Bremen, rough. */ train?: number };

export const CITIES: City[] = [
  { name: "Bremen", country: "DE", lat: 53.0793, lon: 8.8017, train: 0 },
  { name: "Hamburg", country: "DE", lat: 53.5511, lon: 9.9937, train: 60 },
  { name: "Hannover", aliases: ["hanover"], country: "DE", lat: 52.3759, lon: 9.732, train: 65 },
  { name: "Oldenburg", country: "DE", lat: 53.1435, lon: 8.2146, train: 30 },
  { name: "Bremerhaven", country: "DE", lat: 53.5396, lon: 8.5809, train: 40 },
  { name: "Osnabrück", country: "DE", lat: 52.2799, lon: 8.0472, train: 55 },
  { name: "Münster", aliases: ["muenster"], country: "DE", lat: 51.9607, lon: 7.6261, train: 75 },
  { name: "Bielefeld", country: "DE", lat: 52.0302, lon: 8.5325, train: 95 },
  { name: "Dortmund", country: "DE", lat: 51.5136, lon: 7.4653, train: 105 },
  { name: "Braunschweig", aliases: ["brunswick"], country: "DE", lat: 52.2689, lon: 10.5268, train: 105 },
  { name: "Lübeck", aliases: ["luebeck"], country: "DE", lat: 53.8655, lon: 10.6866, train: 115 },
  { name: "Essen", country: "DE", lat: 51.4556, lon: 7.0116, train: 130 },
  { name: "Göttingen", aliases: ["goettingen"], country: "DE", lat: 51.5413, lon: 9.9158, train: 130 },
  { name: "Kiel", country: "DE", lat: 54.3233, lon: 10.1228, train: 135 },
  { name: "Düsseldorf", aliases: ["duesseldorf", "dusseldorf"], country: "DE", lat: 51.2277, lon: 6.7735, train: 165 },
  { name: "Magdeburg", country: "DE", lat: 52.1205, lon: 11.6276, train: 165 },
  { name: "Berlin", country: "DE", lat: 52.52, lon: 13.405, train: 180 },
  { name: "Rostock", country: "DE", lat: 54.0924, lon: 12.0991, train: 180 },
  { name: "Köln", aliases: ["cologne", "koeln", "koln"], country: "DE", lat: 50.9375, lon: 6.9603, train: 185 },
  { name: "Potsdam", country: "DE", lat: 52.3906, lon: 13.0645, train: 200 },
  { name: "Bonn", country: "DE", lat: 50.7374, lon: 7.0982, train: 215 },
  { name: "Frankfurt", aliases: ["frankfurt am main"], country: "DE", lat: 50.1109, lon: 8.6821, train: 225 },
  { name: "Leipzig", country: "DE", lat: 51.3397, lon: 12.3731, train: 225 },
  { name: "Aachen", country: "DE", lat: 50.7753, lon: 6.0839, train: 245 },
  { name: "Darmstadt", country: "DE", lat: 49.8728, lon: 8.6512, train: 245 },
  { name: "Mannheim", country: "DE", lat: 49.4875, lon: 8.466, train: 270 },
  { name: "Nürnberg", aliases: ["nuremberg", "nuernberg"], country: "DE", lat: 49.4521, lon: 11.0767, train: 270 },
  { name: "Heidelberg", country: "DE", lat: 49.3988, lon: 8.6724, train: 285 },
  { name: "Dresden", country: "DE", lat: 51.0504, lon: 13.7373, train: 300 },
  { name: "Karlsruhe", country: "DE", lat: 49.0069, lon: 8.4037, train: 300 },
  { name: "Stuttgart", country: "DE", lat: 48.7758, lon: 9.1829, train: 330 },
  { name: "München", aliases: ["munich", "muenchen"], country: "DE", lat: 48.1351, lon: 11.582, train: 345 },
  { name: "Tübingen", aliases: ["tuebingen"], country: "DE", lat: 48.5216, lon: 9.0576 },
  { name: "Saarbrücken", aliases: ["saarbruecken"], country: "DE", lat: 49.2402, lon: 6.9969 },
  { name: "Groningen", country: "NL", lat: 53.2194, lon: 6.5665, train: 150 },
  { name: "Amsterdam", country: "NL", lat: 52.3676, lon: 4.9041, train: 255 },
  { name: "Rotterdam", country: "NL", lat: 51.9244, lon: 4.4777 },
  { name: "Eindhoven", country: "NL", lat: 51.4416, lon: 5.4697 },
  { name: "Brussels", aliases: ["bruxelles", "brussel"], country: "BE", lat: 50.8503, lon: 4.3517, train: 330 },
  { name: "Copenhagen", aliases: ["københavn", "kobenhavn"], country: "DK", lat: 55.6761, lon: 12.5683, train: 345 },
  { name: "Paris", country: "FR", lat: 48.8566, lon: 2.3522, train: 420 },
  { name: "Lyon", country: "FR", lat: 45.764, lon: 4.8357 },
  { name: "Nice", country: "FR", lat: 43.7102, lon: 7.262 },
  { name: "London", country: "GB", lat: 51.5074, lon: -0.1278 },
  { name: "Cambridge", country: "GB", lat: 52.2053, lon: 0.1218 },
  { name: "Oxford", country: "GB", lat: 51.752, lon: -1.2577 },
  { name: "Edinburgh", country: "GB", lat: 55.9533, lon: -3.1883 },
  { name: "Brighton", country: "GB", lat: 50.8225, lon: -0.1372 },
  { name: "Dublin", country: "IE", lat: 53.3498, lon: -6.2603 },
  { name: "Stockholm", country: "SE", lat: 59.3293, lon: 18.0686 },
  { name: "Oslo", country: "NO", lat: 59.9139, lon: 10.7522 },
  { name: "Helsinki", country: "FI", lat: 60.1699, lon: 24.9384 },
  { name: "Zürich", aliases: ["zurich", "zuerich"], country: "CH", lat: 47.3769, lon: 8.5417 },
  { name: "Lausanne", country: "CH", lat: 46.5197, lon: 6.6323 },
  { name: "Geneva", aliases: ["genève", "geneve", "genf"], country: "CH", lat: 46.2044, lon: 6.1432 },
  { name: "Basel", country: "CH", lat: 47.5596, lon: 7.5886 },
  { name: "Vienna", aliases: ["wien"], country: "AT", lat: 48.2082, lon: 16.3738 },
  { name: "Prague", aliases: ["praha", "prag"], country: "CZ", lat: 50.0755, lon: 14.4378 },
  { name: "Warsaw", aliases: ["warszawa", "warschau"], country: "PL", lat: 52.2297, lon: 21.0122 },
  { name: "Kraków", aliases: ["krakow", "cracow"], country: "PL", lat: 50.0647, lon: 19.945 },
  { name: "Budapest", country: "HU", lat: 47.4979, lon: 19.0402 },
  { name: "Milan", aliases: ["milano", "mailand"], country: "IT", lat: 45.4642, lon: 9.19 },
  { name: "Rome", aliases: ["roma", "rom"], country: "IT", lat: 41.9028, lon: 12.4964 },
  { name: "Barcelona", country: "ES", lat: 41.3851, lon: 2.1734 },
  { name: "Madrid", country: "ES", lat: 40.4168, lon: -3.7038 },
  { name: "Lisbon", aliases: ["lisboa", "lissabon"], country: "PT", lat: 38.7223, lon: -9.1393 },
  { name: "Porto", country: "PT", lat: 41.1579, lon: -8.6291 },
  { name: "Athens", aliases: ["athen"], country: "GR", lat: 37.9838, lon: 23.7275 },
  { name: "Tallinn", country: "EE", lat: 59.437, lon: 24.7536 },
  { name: "Riga", country: "LV", lat: 56.9496, lon: 24.1052 },
  { name: "Vilnius", country: "LT", lat: 54.6872, lon: 25.2797 },
  { name: "Luxembourg", country: "LU", lat: 49.6116, lon: 6.1319 },
  { name: "Belgrade", aliases: ["beograd"], country: "RS", lat: 44.7866, lon: 20.4489 },
  { name: "Istanbul", country: "TR", lat: 41.0082, lon: 28.9784 },
];

export const EUROPE = new Set(
  "AD AL AT BA BE BG BY CH CY CZ DE DK EE ES FI FR GB GR HR HU IE IS IT LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM TR UA VA XK".split(" "),
);

const COUNTRY_NAMES: Record<string, string> = {
  germany: "DE", deutschland: "DE", netherlands: "NL", "the netherlands": "NL", holland: "NL", belgium: "BE", france: "FR", "united kingdom": "GB", uk: "GB",
  england: "GB", scotland: "GB", "great britain": "GB", ireland: "IE", denmark: "DK", sweden: "SE", norway: "NO", finland: "FI", switzerland: "CH",
  schweiz: "CH", austria: "AT", "österreich": "AT", "czech republic": "CZ", czechia: "CZ", poland: "PL", hungary: "HU", italy: "IT", spain: "ES",
  portugal: "PT", greece: "GR", estonia: "EE", latvia: "LV", lithuania: "LT", luxembourg: "LU", serbia: "RS", turkey: "TR", "türkiye": "TR",
  romania: "RO", bulgaria: "BG", croatia: "HR", slovenia: "SI", slovakia: "SK", iceland: "IS", malta: "MT", cyprus: "CY", ukraine: "UA",
  "united states": "US", usa: "US", "u.s.a.": "US", canada: "CA", india: "IN", china: "CN", japan: "JP", "south korea": "KR", korea: "KR",
  singapore: "SG", australia: "AU", brazil: "BR", mexico: "MX", "united arab emirates": "AE", uae: "AE", israel: "IL", thailand: "TH", vietnam: "VN",
  nepal: "NP", "new zealand": "NZ", "south africa": "ZA", argentina: "AR", taiwan: "TW", "hong kong": "HK", russia: "RU", georgia: "GE", armenia: "AM",
};

/** ISO 3166 alpha-2 for a country name or code; undefined when unknown. */
export function countryCode(input: string | undefined | null): string | undefined {
  const value = input?.trim();
  if (!value) return undefined;
  if (/^[A-Za-z]{2}$/.test(value)) return value.toUpperCase();
  return COUNTRY_NAMES[value.toLowerCase()];
}

/** Lowercase, no accents, no punctuation. */
export function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/×/g, "x")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const CITY_INDEX = new Map<string, City>();
for (const city of CITIES) for (const name of [city.name, ...(city.aliases ?? [])]) CITY_INDEX.set(fold(name), city);

/** A city of the table by name ("Oldenburg (Oldb)", "Frankfurt am Main", "Munich"). */
export function findCity(name: string | undefined | null): City | undefined {
  if (!name) return undefined;
  const key = fold(name);
  return CITY_INDEX.get(key) ?? CITY_INDEX.get(key.split(" ")[0] ?? "");
}

/** A table city named anywhere in a free-text place ("Brighton", "Berlin, Germany"). */
export function cityInText(text: string | undefined | null): City | undefined {
  if (!text) return undefined;
  const words = ` ${fold(text)} `;
  for (const [key, city] of CITY_INDEX) if (words.includes(` ${key} `)) return city;
  return undefined;
}

export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

type Placed = Pick<RawEvent, "city" | "country" | "lat" | "lon" | "online">;

function coordsOf(place: Pick<Placed, "city" | "lat" | "lon">): { lat: number; lon: number } | undefined {
  // Some sources send 0,0 for "unknown".
  if (place.lat !== undefined && place.lon !== undefined && (Math.abs(place.lat) > 0.01 || Math.abs(place.lon) > 0.01)) return { lat: place.lat, lon: place.lon };
  const city = findCity(place.city);
  return city ? { lat: city.lat, lon: city.lon } : undefined;
}

export const HOME_KM = 25;
export const NEAR_KM = 130;

export type Place = { zone: Zone; km: number | null; /** "~1 ч поездом", "~640 км". */ travel: string | null };

export function placeOf(event: Placed, home: Home): Place {
  if (event.online) return { zone: "online", km: null, travel: null };
  const pos = coordsOf(event);
  const country = countryCode(event.country) ?? findCity(event.city)?.country;
  const km = pos ? distanceKm(home, pos) : null;
  let zone: Zone;
  if (km !== null && km <= HOME_KM) zone = "home";
  else if (km !== null && km <= NEAR_KM) zone = "near";
  else if (country === home.country) zone = "germany";
  else if (country ? EUROPE.has(country) : false) zone = "europe";
  else zone = "world";
  return { zone, km: km === null ? null : Math.round(km), travel: zone === "home" ? null : travelLabel(event, home, km) };
}

function travelLabel(event: Placed, home: Home, km: number | null): string | null {
  const city = findCity(event.city);
  // The table's train times are from Bremen.
  const fromBremen = distanceKm(home, CITIES[0]!) <= HOME_KM;
  if (city?.train && fromBremen) {
    if (city.train < 50) return `~${Math.round(city.train / 10) * 10} мин поездом`;
    const hours = Math.round(city.train / 30) / 2;
    return `~${String(hours).replace(".", ",")} ч поездом`;
  }
  if (km === null) return null;
  return `~${km < 100 ? Math.round(km / 5) * 5 : Math.round(km / 10) * 10} км`;
}

// --- trips ------------------------------------------------------------------

const TRIP_KM = 60;

function inTripCity(event: Placed, trip: Trip): boolean {
  if (event.online) return false;
  const a = coordsOf(event);
  const b = coordsOf(trip);
  if (a && b) return distanceKm(a, b) <= TRIP_KM;
  return Boolean(event.city) && fold(event.city!) === fold(trip.city);
}

function overlaps(days: { from: string; to: string }, trip: Trip): boolean {
  return days.from <= trip.to && days.to >= trip.from;
}

/** The trip during which the event happens in the trip's city. */
export function tripOf(event: Placed & Pick<RawEvent, "start" | "end" | "tz">, trips: readonly Trip[]): Trip | null {
  const days = daysOf(event);
  return trips.find((trip) => overlaps(days, trip) && inTripCity(event, trip)) ?? null;
}

/** The trip that keeps the user away from an event elsewhere. Multi-week events (online hackathons) do not conflict. */
export function tripConflict(event: Placed & Pick<RawEvent, "start" | "end" | "tz">, trips: readonly Trip[]): Trip | null {
  if (event.online) return null;
  const days = daysOf(event);
  return trips.find((trip) => days.from >= trip.from && days.to <= trip.to && !inTripCity(event, trip)) ?? null;
}

// --- categories and default scores -------------------------------------------

const CATEGORY_RULES: Array<[Category, RegExp]> = [
  ["hackathon", /\b(hackathon|hackaton|hack ?day|hack ?night|hack ?week|buildathon|build ?day|makeathon|datathon|ideathon|game ?jam|hacker house|hack)\b/i],
  ["conference", /\b(conference|konferenz|summit|symposium|summer school|winter school|spring school|workshop|unconference|kongress|congress|forum)\b/i],
  ["career", /\b(career|karriere|recruiting|hiring|job ?fair|jobmesse|internship|talent|open day|company visit|office hours|vc drinks|founders?|investor|pitch)\b/i],
  ["party", /\b(party|rave|club ?night|afterparty|after ?hours|all night|dj|techno|house music|disco|soir[ée]e|mixer|drinks|aperitivo|apéro)\b/i],
  ["music", /\b(concert|konzert|live music|festival|gig|orchestra|orchester|jazz|open air|tour)\b/i],
  ["fun", /\b(stand-?up|comedy|quiz|bingo|board ?games?|spieleabend|brettspiel|karaoke|trivia|improv|poker|game night)\b|стендап|квиз|настольн|мафия/i],
  ["culture", /\b(exhibition|ausstellung|museum|vernissage|kino|cinema|film|movie|theater|theatre|market|markt|flohmarkt|book|lesung|reading|gallery|galerie|art|weihnachtsmarkt)\b/i],
  ["sport", /\b(run|running|lauf|marathon|volleyball|tennis|football|fußball|hike|hiking|wanderung|bouldern|climbing|padel|cycling|ski|sport)\b/i],
  ["meetup", /\b(meetup|meet-up|talks?|networking|reading group|study group|community|stammtisch|get-together|user group|lecture|vortrag|seminar)\b/i],
];

const SOURCE_CATEGORY: Record<string, Category> = { devpost: "hackathon", mlh: "hackathon", ra: "party", confs: "conference", aideadlines: "conference" };

/** A category from the source and the words of the title. */
export function guessCategory(event: Pick<RawEvent, "source" | "title" | "tags" | "category">): Category {
  if (event.category) return event.category;
  const fixed = SOURCE_CATEGORY[event.source];
  if (fixed) return fixed;
  const text = `${event.title} ${(event.tags ?? []).join(" ")}`;
  for (const [category, pattern] of CATEGORY_RULES) if (pattern.test(text)) return category;
  return event.source === "luma" || event.source === "meetup" ? "meetup" : "other";
}

const STRONG = /\b(diffusion|speculative decoding|llm inference|efficient inference|distillation|neurips|icml|iclr|machine learning (hackathon|summer school|conference)|ml (hackathon|summer school)|ai research|research (mixer|dinner|night|meetup))\b/i;
const PROFESSIONAL =
  /\b(ai|a\.i\.|ki|ml|llms?|genai|gen ai|machine learning|deep learning|data science|nlp|agents?|agentic|pytorch|research|researchers?|phd|doctoral|hackathon|startups?|founders?|vc|venture|deeptech|deep tech|claude|anthropic|openai|mistral|hugging ?face|gpu|inference|mlops|python|jetbrains|neural|transformers?|robotics)\b/i;
const UNFIT =
  /\b(yoga|pilates|ritual|rauhn\w*|ladies only|women only|women'?s|for women|frauen|kinder|kids|ab \d+ jahre|breathwork|kakao|cacao|tantra|meditation|sound ?bath|astrolog\w*|tarot|mums?|moms?|internal hackathon|high school|senior design)\b/i;
const TOP_VENUES = /^(neurips|icml|iclr)\b/i;
const LEISURE: ReadonlySet<Category> = new Set(["party", "music", "fun", "culture", "sport"]);

/**
 * The score an event gets before the agent looks at it: 0 clearly not for the
 * user, 1 maybe, 2 matches the professional profile, 3 matches it closely.
 */
export function autoScore(event: Pick<Event, "source" | "title" | "tags" | "category" | "description" | "guests">): 0 | 1 | 2 | 3 {
  const text = `${event.title} ${(event.tags ?? []).join(" ")}`;
  if (UNFIT.test(text)) return 0;
  if (event.source === "aideadlines") return TOP_VENUES.test(event.title) ? 3 : 2;
  // An event of a calendar the user follows is worth a look wherever it is.
  if (event.tags?.includes("followed")) return STRONG.test(text) ? 3 : 2;
  if (STRONG.test(text)) return 3;
  const category = guessCategory(event);
  if (LEISURE.has(category)) return event.tags?.includes("pick") || event.tags?.includes("popular") || (event.guests ?? 0) >= 150 ? 2 : 1;
  if (PROFESSIONAL.test(text) || PROFESSIONAL.test(event.description ?? "")) return 2;
  return 1;
}

export function effectiveScore(event: Event): number {
  return event.score ?? autoScore(event);
}

const FAR_CATEGORIES: ReadonlySet<Category> = new Set(["hackathon", "conference"]);

/**
 * Whether the feed shows the event when the "all" switch is off. The farther
 * the event, the better it must match: anything decent at home and during a
 * trip, good events in the rest of Germany and online, only hackathons,
 * conferences and top matches elsewhere in Europe, only top matches beyond.
 */
export function fitsFeed(score: number, state: State, zone: Zone, inTrip: boolean, category: Category): boolean {
  if (state === "hidden") return false;
  if (state === "saved" || state === "going") return true;
  if (score <= 0) return false;
  if (inTrip || zone === "home" || zone === "near") return score >= 1;
  if (zone === "germany" || zone === "online") return score >= 2;
  if (zone === "europe") return score >= 3 || (score >= 2 && FAR_CATEGORIES.has(category));
  return score >= 3;
}

// --- duplicates ---------------------------------------------------------------

const STOP = new Set(["the", "a", "an", "at", "in", "by", "with", "and", "of", "for", "to", "on", "der", "die", "das", "und", "im", "x", "vs", "presents", "live", "edition"]);

const titleWords = (title: string) =>
  fold(title)
    .split(" ")
    .filter((word) => word && !STOP.has(word));

/** The same event listed by two sources often has the same day, city and first words. */
export function signature(event: Pick<RawEvent, "title" | "start" | "tz" | "city" | "online">): string {
  const words = titleWords(event.title).slice(0, 3).join(" ");
  const place = event.online ? "online" : fold(findCity(event.city)?.name ?? event.city ?? "");
  return `${localDate(event.start, event.tz)}|${place}|${words}`;
}

/** Share of common words in two titles, 0–1. */
export function titleSimilarity(a: string, b: string): number {
  const one = new Set(titleWords(a));
  const two = new Set(titleWords(b));
  if (one.size === 0 || two.size === 0) return 0;
  let common = 0;
  for (const word of one) if (two.has(word)) common++;
  return common / (one.size + two.size - common);
}

/** A page address without its protocol, `www.`, query and trailing slash; Luma's two domains count as one. */
export function pageKey(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/^lu\.ma\//, "luma.com/");
}

/** Luma event links in a text, as `https://luma.com/<slug>`. */
export function lumaLinks(text: string | undefined | null): string[] {
  const found = new Set<string>();
  for (const match of (text ?? "").matchAll(/https?:\/\/(?:www\.)?(?:lu\.ma|luma\.com)\/([A-Za-z0-9][A-Za-z0-9_-]{2,60})(?![A-Za-z0-9_/-])/g)) {
    const slug = match[1]!;
    // Sections of the site, not events.
    if (!["discover", "home", "calendar", "user", "signin", "create", "explore", "pricing", "event"].includes(slug.toLowerCase())) found.add(`https://luma.com/${slug}`);
  }
  return [...found].slice(0, 4);
}

type Dupable = Pick<Event, "key" | "source" | "url" | "title" | "start" | "end" | "tz" | "city" | "online"> & Partial<Pick<Event, "alt" | "sameAs">>;

const SAME_TIME_MS = 45 * 60_000;
const SIMILAR_TITLES = 0.6;
const SAME_SOURCE_TITLES = 0.85;

/**
 * Whether two stored events are one real event. Sure when one names the
 * other's page. Otherwise both must be on the same day in the same city (or
 * both online) at about the same time, with titles that share most words; two
 * listings of one source must match almost word for word.
 */
export function isDuplicate(a: Dupable, b: Dupable): boolean {
  if (a.key === b.key) return false;
  const day = localDate(a.start, a.tz);
  // A registration link can only point at the same occasion.
  const near = Math.abs(daysBetween(day, localDate(b.start, b.tz))) <= 1;
  const pagesOf = (event: Dupable) => new Set([event.url, ...(event.alt ?? []), ...(event.sameAs ?? [])].map(pageKey));
  const own = (event: Dupable) => [event.url, ...(event.alt ?? [])].map(pageKey);
  if (near) {
    const pagesA = pagesOf(a);
    const pagesB = pagesOf(b);
    if (own(b).some((page) => pagesA.has(page)) || own(a).some((page) => pagesB.has(page))) return true;
  }
  if (day !== localDate(b.start, b.tz) || a.online !== b.online) return false;
  if (!a.online && fold(findCity(a.city)?.name ?? a.city ?? "") !== fold(findCity(b.city)?.name ?? b.city ?? "")) return false;
  const timed = !isDateOnly(a.start) && !isDateOnly(b.start);
  if (timed && Math.abs(Date.parse(a.start) - Date.parse(b.start)) > SAME_TIME_MS) return false;
  const similarity = titleSimilarity(a.title, b.title);
  if (a.source === b.source || !timed) return similarity >= SAME_SOURCE_TITLES;
  return similarity >= SIMILAR_TITLES || signature(a) === signature(b);
}

/** Which page stays when two sources list one event: Luma first, a find from the web last. */
const SOURCE_RANK = ["luma", "devpost", "mlh", "ra", "meetup", "confs", "aideadlines", "web"];
const rankOf = (source: string) => {
  const rank = SOURCE_RANK.indexOf(source);
  return rank < 0 ? SOURCE_RANK.length : rank;
};
const STATE_RANK: Record<State, number> = { none: 0, hidden: 1, saved: 2, going: 3 };

/** The event to keep of two duplicates, and the one to fold into it. */
export function pickPrimary<T extends Pick<Event, "source" | "firstSeen">>(a: T, b: T): [T, T] {
  const order = rankOf(a.source) - rankOf(b.source) || a.firstSeen.localeCompare(b.firstSeen);
  return order <= 0 ? [a, b] : [b, a];
}

/**
 * Fold `dup` into `keep`: the kept page gains the other page's link and
 * whatever it lacked (text, venue, price, the user's decision, the score).
 */
export function mergeEvents(keep: Event, dup: Event): Event {
  const pages = [dup.url, ...(dup.alt ?? []), ...(keep.alt ?? [])].filter((url, index, all) => pageKey(url) !== pageKey(keep.url) && all.findIndex((other) => pageKey(other) === pageKey(url)) === index);
  const scored = keep.score !== undefined ? keep : dup.score !== undefined ? dup : null;
  return {
    ...keep,
    alt: pages.length ? pages.slice(0, 6) : undefined,
    merged: [...new Set([...(keep.merged ?? []), dup.key, ...(dup.merged ?? [])])].slice(0, 12),
    description: keep.description ?? dup.description,
    about: keep.about ?? dup.about,
    venue: keep.venue ?? dup.venue,
    host: keep.host ?? dup.host,
    city: keep.city ?? dup.city,
    country: keep.country ?? dup.country,
    lat: keep.lat ?? dup.lat,
    lon: keep.lon ?? dup.lon,
    end: keep.end ?? dup.end,
    price: keep.price ?? (keep.free === undefined ? dup.price : undefined),
    free: keep.free ?? dup.free,
    guests: Math.max(keep.guests ?? 0, dup.guests ?? 0) || undefined,
    deadline: keep.deadline ?? dup.deadline,
    deadlineLabel: keep.deadline ? keep.deadlineLabel : dup.deadlineLabel,
    category: keep.category ?? dup.category,
    score: scored?.score,
    why: scored?.why,
    triagedAt: scored?.triagedAt,
    state: STATE_RANK[dup.state] > STATE_RANK[keep.state] ? dup.state : keep.state,
    reg: keep.reg ?? dup.reg,
    firstSeen: keep.firstSeen < dup.firstSeen ? keep.firstSeen : dup.firstSeen,
    digestedAt: keep.digestedAt ?? dup.digestedAt,
    remindedAt: keep.remindedAt ?? dup.remindedAt,
  };
}

/**
 * Find duplicates among events and fold them. Returns the events to store
 * and the ones that went away.
 */
export function foldDuplicates(events: readonly Event[]): { changed: Event[]; removed: Event[] } {
  const byDay = new Map<string, Event[]>();
  for (const event of events) {
    const day = localDate(event.start, event.tz);
    byDay.set(day, [...(byDay.get(day) ?? []), event]);
  }
  const current = new Map(events.map((event) => [event.key, event]));
  const changed = new Map<string, Event>();
  const removed: Event[] = [];
  const days = [...byDay.keys()].sort();
  for (const day of days) {
    // A link can name the page of an event that starts the evening before or after.
    const pool = [...(byDay.get(day) ?? []), ...(byDay.get(addDays(day, 1)) ?? [])];
    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        const a = current.get(pool[i]!.key);
        const b = current.get(pool[j]!.key);
        if (!a || !b || !isDuplicate(a, b)) continue;
        const [keep, dup] = pickPrimary(a, b);
        const merged = mergeEvents(keep, dup);
        current.set(merged.key, merged);
        current.delete(dup.key);
        changed.set(merged.key, merged);
        changed.delete(dup.key);
        removed.push(dup);
      }
    }
  }
  return { changed: [...changed.values()], removed };
}

// --- the view the page and the CLI use -----------------------------------------

export const eventViewSchema = eventSchema.extend({
  category: z.enum(CATEGORIES),
  /** The triage score, or the default one. */
  eff: z.number(),
  zone: z.enum(ZONES),
  km: z.number().nullable(),
  travel: z.string().nullable(),
  /** First and last day in the venue's zone. */
  from: dateSchema,
  to: dateSchema,
  time: z.string().nullable(),
  tripId: z.string().nullable(),
  conflictTripId: z.string().nullable(),
  /** First seen in the last two days. */
  fresh: z.boolean(),
  fits: z.boolean(),
  /** Days until the deadline; null without one or after it. */
  deadlineIn: z.number().nullable(),
});
export type EventView = z.infer<typeof eventViewSchema>;

const FRESH_MS = 48 * 3_600_000;

export function viewOf(event: Event, config: Pick<Config, "home" | "trips">, now: Date): EventView {
  const place = placeOf(event, config.home);
  const days = daysOf(event);
  const today = localDate(now);
  const trip = tripOf(event, config.trips);
  const conflict = trip ? null : tripConflict(event, config.trips);
  const category = guessCategory(event);
  const eff = effectiveScore(event);
  const deadlineIn = event.deadline && event.deadline >= today ? daysBetween(today, event.deadline) : null;
  return {
    ...event,
    category,
    eff,
    ...place,
    from: days.from,
    to: days.to,
    time: localTime(event.start, zoneOf(event)),
    tripId: trip?.id ?? null,
    conflictTripId: conflict?.id ?? null,
    fresh: now.getTime() - Date.parse(event.firstSeen) < FRESH_MS,
    fits: fitsFeed(eff, event.state, place.zone, Boolean(trip), category),
    deadlineIn,
  };
}

/** Not over yet: its last day is today or later. */
export function isUpcoming(event: Pick<RawEvent, "start" | "end" | "tz"> & { online?: boolean }, today: string): boolean {
  return daysOf(event).to >= today;
}

/** The day the feed sorts an event by: a running event counts as today. */
export function sortDay(view: Pick<EventView, "from" | "to">, today: string): string {
  return view.from < today && view.to >= today ? today : view.from;
}

export function byDate(today: string) {
  return (a: EventView, b: EventView) =>
    sortDay(a, today).localeCompare(sortDay(b, today)) || (a.time ?? "").localeCompare(b.time ?? "") || b.eff - a.eff || a.title.localeCompare(b.title);
}

export type Filter = {
  search?: string;
  zone?: Zone | "trip";
  category?: Category;
  state?: State | "open";
  freeOnly?: boolean;
  /** Also events the feed rule leaves out. */
  all?: boolean;
  minScore?: number;
  fresh?: boolean;
  untriaged?: boolean;
  source?: string;
  /** Only events that start within this many days. */
  days?: number;
};

export function matches(view: EventView, filter: Filter, today: string): boolean {
  if (filter.state === "open" ? view.state === "hidden" : filter.state ? view.state !== filter.state : !filter.all && view.state === "hidden") return false;
  if (!filter.all && !filter.state && !view.fits) return false;
  if (filter.zone === "trip" ? !view.tripId : filter.zone ? view.zone !== filter.zone : false) return false;
  if (filter.category && view.category !== filter.category) return false;
  if (filter.freeOnly && view.free !== true) return false;
  if (filter.minScore !== undefined && view.eff < filter.minScore) return false;
  if (filter.fresh && !view.fresh) return false;
  if (filter.untriaged && view.score !== undefined) return false;
  if (filter.source && view.source !== filter.source) return false;
  if (filter.days !== undefined && sortDay(view, today) > addDays(today, filter.days)) return false;
  if (filter.search) {
    const hay = fold(`${view.title} ${view.city ?? ""} ${view.host ?? ""} ${view.venue ?? ""} ${view.why ?? ""} ${(view.tags ?? []).join(" ")} ${view.description ?? ""}`);
    for (const word of fold(filter.search).split(" ")) if (word && !hay.includes(word)) return false;
  }
  return true;
}

// --- text ------------------------------------------------------------------

/** The short text a card shows: the agent's summary, else the source's own text. */
export function blurbOf(view: Pick<EventView, "about" | "description" | "tags" | "venue" | "source">): string | null {
  if (view.about) return view.about;
  if (view.description) return view.description.length > 240 ? `${view.description.slice(0, 239)}…` : view.description;
  const genres = (view.tags ?? []).filter((tag) => tag !== "pick" && tag !== "popular");
  if (view.source === "ra" && (genres.length || view.venue)) return [genres.length ? genres.join(", ") : "", view.venue ? `клуб ${view.venue}` : ""].filter(Boolean).join(" · ");
  return null;
}

export const stars = (score: number) => "★".repeat(Math.max(0, Math.min(3, score))) + "☆".repeat(3 - Math.max(0, Math.min(3, score)));

export function whenText(view: Pick<EventView, "from" | "to" | "time">): string {
  const day = view.from === view.to ? `${weekdayName(view.from)} ${shortDate(view.from)}` : dateRange(view.from, view.to);
  return view.time && view.from === view.to ? `${day} ${view.time}` : day;
}

export function whereText(view: Pick<EventView, "online" | "city" | "country" | "zone" | "travel">): string {
  if (view.online) return "онлайн";
  const city = view.city ?? countryCode(view.country) ?? "место не указано";
  return view.travel ? `${city}, ${view.travel}` : city;
}

export function priceText(view: Pick<EventView, "free" | "price" | "approval" | "soldOut">): string {
  const parts: string[] = [];
  if (view.soldOut) parts.push("мест нет");
  if (view.free === true) parts.push("бесплатно");
  else if (view.price) parts.push(view.price);
  else if (view.free === false) parts.push("платно");
  if (view.approval) parts.push("по одобрению");
  return parts.join(", ");
}

/** One line for lists in the CLI. */
export function lineOf(view: EventView): string {
  const bits = [view.id, stars(view.eff) + (view.score === undefined ? "?" : ""), whenText(view), whereText(view), `[${view.category}]`, view.title];
  const tail = [view.source, priceText(view), view.deadlineIn !== null ? `deadline ${view.deadline} (${view.deadlineLabel ?? "deadline"})` : "", view.state !== "none" ? view.state : "", view.reg ? `reg:${view.reg.status}` : ""].filter(Boolean);
  return `${bits.join("  ")}  (${tail.join("; ")})  ${view.url}`;
}

/** The Google Calendar "new event" link with the event filled in. */
export function calendarLink(view: Pick<EventView, "title" | "start" | "end" | "from" | "to" | "url" | "venue" | "city" | "online">): string {
  const compact = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  let dates: string;
  if (isDateOnly(view.start)) dates = `${view.from.replace(/-/g, "")}/${addDays(view.to, 1).replace(/-/g, "")}`;
  else {
    const start = new Date(view.start);
    const end = view.end && !isDateOnly(view.end) ? new Date(view.end) : new Date(start.getTime() + 2 * 3_600_000);
    dates = `${compact(start.toISOString())}/${compact(end.toISOString())}`;
  }
  const params = new URLSearchParams({ action: "TEMPLATE", text: view.title, dates, details: view.url, location: view.online ? "Online" : [view.venue, view.city].filter(Boolean).join(", ") });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// --- digest ------------------------------------------------------------------

export const REMIND_DAYS = 3;

export type Digest = { text: string; newIds: string[]; deadlineIds: string[] };

/**
 * The text for Telegram: top new events once (only ones the agent rated),
 * deadlines once when three days or fewer remain (saved events and the
 * agent's top picks), and on Thursdays the picks for the weekend.
 */
export function buildDigest(views: readonly EventView[], now: Date): Digest {
  const today = localDate(now);
  const open = views.filter((view) => view.state !== "hidden" && view.to >= today);
  const line = (view: EventView) => `• ${whenText(view)} · ${whereText(view)} — ${view.title}${view.why ? ` (${view.why})` : ""}\n  ${view.url}`;

  const fresh = open
    .filter((view) => !view.digestedAt && view.fits && view.score !== undefined && view.eff >= 3 && view.state === "none" && !view.conflictTripId)
    .sort(byDate(today))
    .slice(0, 4);
  const deadlines = open
    .filter((view) => view.deadlineIn !== null && view.deadlineIn <= REMIND_DAYS && !view.remindedAt && (view.state === "saved" || view.state === "going" || (view.fits && view.score === 3)) && view.reg?.status !== "registered")
    .sort((a, b) => a.deadline!.localeCompare(b.deadline!))
    .slice(0, 4);
  const sections: string[] = [];
  if (fresh.length) sections.push(`Новые события для тебя:\n${fresh.map(line).join("\n")}`);
  if (deadlines.length) {
    sections.push(
      `Дедлайны:\n${deadlines.map((view) => `• ${view.deadlineIn === 0 ? "сегодня" : view.deadlineIn === 1 ? "завтра" : `через ${view.deadlineIn} дн.`} (${view.deadlineLabel ?? "дедлайн"}, ${shortDate(view.deadline!)}) — ${view.title}\n  ${view.url}`).join("\n")}`,
    );
  }
  if (weekday(today) === 4) {
    const friday = addDays(today, 1);
    const sunday = addDays(today, 3);
    const weekend = open
      .filter((view) => view.fits && view.eff >= 2 && sortDay(view, today) >= friday && view.from <= sunday && (view.zone === "home" || view.zone === "near" || view.tripId !== null))
      .sort((a, b) => b.eff - a.eff || byDate(today)(a, b))
      .slice(0, 5)
      .sort(byDate(today));
    if (weekend.length) sections.push(`На выходные:\n${weekend.map(line).join("\n")}`);
  }
  return { text: sections.join("\n\n"), newIds: fresh.map((view) => view.id), deadlineIds: deadlines.map((view) => view.id) };
}
