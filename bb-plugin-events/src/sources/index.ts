// The sources, and one run over them.
import { localDate, lumaLinks, rawEventSchema, type Calendar, type Home, type RawEvent, type SourceRun, type Trip } from "../model";
import { aideadlines } from "./aideadlines";
import { confs } from "./confs";
import { devpost } from "./devpost";
import { luma, lumaCalendar, lumaEvent } from "./luma";
import { meetup } from "./meetup";
import { mlh } from "./mlh";
import { ra } from "./ra";
import type { Source, SourceCtx } from "./types";

export const SOURCES: readonly Source[] = [luma, meetup, devpost, mlh, ra, confs, aideadlines];

// A plain browser name: several of these sites refuse unknown clients.
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const REQUEST_MS = 25_000;
const SOURCE_MS = 100_000;

export type RunResult = { events: RawEvent[]; runs: Record<string, SourceRun & { notes: string[] }> };

type CtxOptions = {
  now: Date;
  home: Home;
  trips: readonly Trip[];
  calendars?: readonly Calendar[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  stored?: (key: string) => { description?: string; score?: number; folded?: boolean } | undefined;
  lacking?: (source: string) => Array<{ key: string; url: string }>;
};

/** What one source run (or one single request for a source) works with. */
function makeCtx(options: CtxOptions, limitMs: number): { ctx: SourceCtx; notes: string[]; started: number } {
  const fetchImpl = options.fetchImpl ?? fetch;
  const today = localDate(options.now);
  const started = Date.now();
  const notes: string[] = [];
  const limit = AbortSignal.timeout(limitMs);
  const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit;
  const request = async (url: string, init: RequestInit | undefined, accept: string) => {
    const response = await fetchImpl(url, {
      ...init,
      headers: { "user-agent": USER_AGENT, accept, ...(init?.headers as Record<string, string> | undefined) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
    return response;
  };
  const ctx: SourceCtx = {
    now: options.now,
    today,
    home: options.home,
    trips: options.trips.filter((trip) => trip.to >= today),
    calendars: options.calendars ?? [],
    signal,
    json: async <T>(url: string, init?: RequestInit) => (await (await request(url, init, "application/json")).json()) as T,
    text: async (url, init) => (await request(url, init, "text/html,application/xhtml+xml,*/*")).text(),
    pause: (ms) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("stopped"));
          },
          { once: true },
        );
      }),
    note: (message) => notes.push(message.slice(0, 200)),
    stored: (key) => options.stored?.(key),
    elapsed: () => Date.now() - started,
    lacking: (source) => options.lacking?.(source) ?? [],
  };
  return { ctx, notes, started };
}

/** One Luma event by its page address, for `bb events add --url https://luma.com/...`; null when the page is not an event. */
export async function readLumaPage(url: string, options: CtxOptions): Promise<RawEvent | null> {
  const slug = lumaLinks(url)[0]?.split("/").pop();
  if (!slug) return null;
  const event = await lumaEvent(makeCtx(options, REQUEST_MS).ctx, slug);
  return event ? rawEventSchema.parse(event) : null;
}

/** The Luma calendar behind an address: a calendar page (`luma.com/<slug>`) or one of its events. */
export async function readLumaCalendar(address: string, options: CtxOptions): Promise<{ id: string; name: string; slug?: string } | null> {
  return lumaCalendar(makeCtx(options, REQUEST_MS).ctx, address);
}

export async function runSources(options: CtxOptions & { only?: readonly string[] }): Promise<RunResult> {
  const picked = SOURCES.filter((source) => !options.only?.length || options.only.includes(source.id));
  const events: RawEvent[] = [];
  const runs: RunResult["runs"] = {};
  await Promise.all(
    picked.map(async (source) => {
      const { ctx, notes, started } = makeCtx(options, SOURCE_MS);
      try {
        const raw = await source.fetch(ctx);
        let found = 0;
        for (const item of raw) {
          const parsed = rawEventSchema.safeParse(item);
          if (parsed.success) {
            events.push(parsed.data);
            found++;
          } else if (notes.length < 5) notes.push(`skipped "${String(item.title).slice(0, 40)}": ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
        }
        runs[source.id] = { ok: true, found, added: 0, ms: Date.now() - started, notes };
      } catch (error) {
        runs[source.id] = { ok: false, found: 0, added: 0, ms: Date.now() - started, error: (error instanceof Error ? error.message : String(error)).slice(0, 200), notes };
      }
    }),
  );
  return { events, runs };
}
