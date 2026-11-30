// bb-plugin-events — a feed of events worth going to.
//
// - Sources (src/sources) read public catalogues: Luma, Meetup, Devpost, MLH,
//   Resident Advisor, confs.tech and the ML conference deadlines. `bb events
//   fetch` runs them and stores what is new; no model is involved.
// - An agent triages the new events with `bb events triage` and `bb events
//   rate`, adds finds from the web with `bb events add`, and keeps the trips
//   in step with `bb events trip` (see skills/events/SKILL.md).
// - The UI is an Events page: the feed with filters, saved events, deadlines
//   and trips. server.ts publishes "events-changed" after every write.
// - Events live in the plugin's SQLite database, one JSON row each; the
//   config (home, interest profile, trips, last fetch) lives under one kv key.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  addDays,
  autoScore,
  buildDigest,
  byDate,
  calendarSchema,
  CALENDARS_MAX,
  CATEGORIES,
  configSchema,
  dateSchema,
  defaultConfig,
  eventSchema,
  eventViewSchema,
  EventsError,
  findCity,
  foldDuplicates,
  homeSchema,
  isDateOnly,
  isUpcoming,
  lineOf,
  localDate,
  lumaLinks,
  matches,
  mergeEvents,
  pageKey,
  priceText,
  profileSchema,
  rawEventSchema,
  registrationSchema,
  REG_STATUSES,
  resolveDate,
  sourceRunSchema,
  STATES,
  tripSchema,
  viewOf,
  whenText,
  whereText,
  ZONES,
  zonedToInstant,
  type Calendar,
  type Config,
  type Event,
  type EventView,
  type Filter,
  type RawEvent,
  type Trip,
} from "./src/model";
import { readLumaCalendar, readLumaPage, runSources, SOURCES } from "./src/sources/index";

export type { Category, Config, Event, EventView, Profile, State, Trip, Zone } from "./src/model";

const snapshotSchema = z.object({
  today: z.string(),
  /** Events that are not over, oldest first. */
  events: z.array(eventViewSchema),
  trips: z.array(tripSchema),
  /** Organisers' calendars the user follows. */
  calendars: z.array(calendarSchema),
  profile: profileSchema,
  home: homeSchema,
  lastFetch: z.object({ at: z.string(), added: z.number(), sources: z.record(z.string(), sourceRunSchema) }).nullable(),
  fetching: z.boolean(),
  /** Events no one has rated yet. */
  untriaged: z.number(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const ok = z.object({ ok: z.literal(true) });

export const rpcContract = defineRpcContract({
  snapshot: { input: z.object({}).strict(), output: snapshotSchema },
  setState: { input: z.object({ id: z.string(), state: z.enum(STATES) }).strict(), output: ok },
  register: { input: z.object({ id: z.string() }).strict(), output: z.object({ threadId: z.string() }) },
  refresh: { input: z.object({}).strict(), output: z.object({ started: z.boolean() }) },
  addTrip: { input: z.object({ city: z.string(), from: z.string(), to: z.string(), label: z.string().optional() }).strict(), output: ok },
  removeTrip: { input: z.object({ id: z.string() }).strict(), output: ok },
  /** Follow the calendar of an event (by event id) or the one behind a Luma address. */
  followCalendar: { input: z.object({ eventId: z.string().optional(), address: z.string().max(300).optional() }).strict(), output: z.object({ name: z.string() }) },
  unfollowCalendar: { input: z.object({ id: z.string() }).strict(), output: ok },
  setProfile: { input: profileSchema.partial().strict(), output: ok },
});

export const CHANGED = "events-changed";
const CONFIG_KEY = "config";
/** Past events are kept this long; saved ones longer, as a record. */
const KEEP_PAST_DAYS = 3;
const KEEP_SAVED_DAYS = 60;
const SNAPSHOT_LIMIT = 1500;
const TRIAGE_DEFAULT = 40;
/** Ratings per `bb events rate` call: a batch an agent has read, not a generated list. */
const RATE_MAX = 40;

const DEFAULT_HOW_TO = [
  "1. Luma: работай через вкладку Luma, где я вошёл, в браузере bb на MacBook, через интерфейс, одно событие за короткий заход. Рецепт и скрипты — в заметке памяти проекта `neurips-paris-2026-events` и в `neurips-paris-2026/scripts/`; готовые ответы для анкет — в `neurips-paris-2026/README.md`, раздел «Form answers». Не вызывай `api.luma.com/event/register` напрямую.",
  "2. Бесплатное событие без анкеты или с вопросами, на которые есть готовые ответы, регистрируй сразу. Платное, с необычными вопросами или с подтверждением телефона — подготовь всё до последнего клика и спроси меня.",
  "3. Другие сайты (Meetup, Devpost, сайт организатора): подготовь регистрацию до последнего клика и спроси меня.",
].join("\n");

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    registerProject: { type: "project", label: "Project for registration threads (default: the project named daily)" },
    registerHowTo: {
      type: "string",
      label: "How the agent registers for an event (goes into the thread's prompt)",
      experimental_multiline: true,
      default: DEFAULT_HOW_TO,
    },
  });

  // --- storage -------------------------------------------------------------
  let config: Config;
  {
    const stored = await bb.storage.kv.get<unknown>(CONFIG_KEY);
    const parsed = configSchema.safeParse(stored);
    if (parsed.success) config = parsed.data;
    else {
      if (stored !== undefined) bb.log.warn(`unreadable config, starting from defaults: ${parsed.error.issues[0]?.message}`);
      config = defaultConfig();
      await bb.storage.kv.set(CONFIG_KEY, config);
    }
  }

  const db = bb.storage.database();
  bb.storage.migrate(db, [`CREATE TABLE IF NOT EXISTS events (key TEXT PRIMARY KEY, data TEXT NOT NULL)`]);
  const putRow = db.prepare(`INSERT INTO events (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data`);
  const dropRow = db.prepare(`DELETE FROM events WHERE key = ?`);

  /** Every event by its source key. */
  const events = new Map<string, Event>();
  const keyById = new Map<string, string>();
  /** Source key of a folded duplicate → key of the event that absorbed it. */
  const keptAs = new Map<string, string>();
  for (const row of db.prepare(`SELECT key, data FROM events`).all() as Array<{ key: string; data: string }>) {
    try {
      const event = eventSchema.parse(JSON.parse(row.data));
      events.set(event.key, event);
      keyById.set(event.id, event.key);
      for (const key of event.merged ?? []) keptAs.set(key, event.key);
    } catch {
      bb.log.warn(`skipping unreadable event ${row.key}`);
    }
  }

  // Writes run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }
  const publish = () => bb.realtime.publish(CHANGED, {});

  function save(changed: Iterable<Event>, removed: Iterable<Event> = []) {
    db.transaction(() => {
      for (const event of changed) putRow.run(event.key, JSON.stringify(event));
      for (const event of removed) dropRow.run(event.key);
    })();
    publish();
  }

  async function saveConfig(next: Config) {
    config = configSchema.parse(next);
    await bb.storage.kv.set(CONFIG_KEY, config);
    publish();
  }

  function idFor(key: string): string {
    const hash = BigInt(`0x${createHash("sha1").update(key).digest("hex").slice(0, 15)}`).toString(36);
    for (let length = 5; length <= hash.length; length++) {
      const id = `e${hash.slice(0, length)}`;
      const owner = keyById.get(id);
      if (!owner || owner === key) return id;
    }
    return `e${hash}`;
  }

  function find(id: string): Event {
    const key = keyById.get(id.trim()) ?? (events.has(id.trim()) ? id.trim() : undefined);
    const event = key ? events.get(key) : undefined;
    if (!event) throw new EventsError(`no event ${id}`, "event_not_found", "Run `bb events list` for ids.");
    return event;
  }

  function put(event: Event): Event {
    // No `undefined` keys: RPC results and stored rows are plain JSON.
    const checked = eventSchema.parse(JSON.parse(JSON.stringify(event)));
    events.set(checked.key, checked);
    keyById.set(checked.id, checked.key);
    for (const key of checked.merged ?? []) keptAs.set(key, checked.key);
    return checked;
  }

  function drop(event: Event) {
    events.delete(event.key);
    keyById.delete(event.id);
    for (const key of event.merged ?? []) if (keptAs.get(key) === event.key) keptAs.delete(key);
  }

  /** Fold duplicates among upcoming events; the caller saves the result. */
  function dedupe(now: Date): { changed: Event[]; removed: Event[] } {
    const day = addDays(localDate(now), -1);
    const result = foldDuplicates([...events.values()].filter((event) => isUpcoming(event, day)));
    for (const event of result.removed) drop(event);
    const changed = result.changed.map(put);
    if (result.removed.length) bb.log.info(`dedupe: folded ${result.removed.length} duplicates`);
    return { changed, removed: result.removed };
  }

  /** Store what the sources returned. New events get an id; known ones keep the user's and the agent's fields. */
  function upsert(raws: readonly RawEvent[], now: Date): { added: Event[]; changed: Event[] } {
    const stamp = now.toISOString();
    const added: Event[] = [];
    const changed = new Map<string, Event>();
    for (const item of raws) {
      // Without `undefined` keys, so that a list entry never wipes a stored description.
      const raw = JSON.parse(JSON.stringify(item)) as RawEvent;
      const owner = keptAs.get(raw.key);
      if (owner && events.has(owner)) {
        // A duplicate folded earlier: its listing only shows the event is still on.
        const kept = put({ ...events.get(owner)!, lastSeen: stamp });
        changed.set(kept.key, kept);
        continue;
      }
      const known = events.get(raw.key);
      if (known) {
        // The agent's category, deadline and description win over the source's.
        const keep = known.triagedAt ? { category: known.category ?? raw.category, deadline: known.deadline ?? raw.deadline, deadlineLabel: known.deadlineLabel ?? raw.deadlineLabel, description: known.description ?? raw.description } : {};
        const next = put({ ...known, ...raw, ...keep, lastSeen: stamp });
        changed.set(next.key, next);
        continue;
      }
      const event = put({ ...raw, id: idFor(raw.key), state: "none", firstSeen: stamp, lastSeen: stamp });
      added.push(event);
      changed.set(event.key, event);
    }
    return { added, changed: [...changed.values()] };
  }

  function prune(now: Date): Event[] {
    const today = localDate(now);
    const removed: Event[] = [];
    for (const event of events.values()) {
      const kept = event.state === "saved" || event.state === "going" ? KEEP_SAVED_DAYS : KEEP_PAST_DAYS;
      if (!isUpcoming(event, addDays(today, -kept))) removed.push(event);
    }
    for (const event of removed) drop(event);
    return removed;
  }

  // --- views ---------------------------------------------------------------
  const today = () => localDate(new Date());

  function upcoming(now = new Date()): EventView[] {
    const day = localDate(now);
    const views: EventView[] = [];
    for (const event of events.values()) if (isUpcoming(event, day)) views.push(viewOf(event, config, now));
    return views.sort(byDate(day));
  }

  function snapshot(): Snapshot {
    const now = new Date();
    const views = upcoming(now);
    const result: Snapshot = {
      today: localDate(now),
      events: views.slice(0, SNAPSHOT_LIMIT).map((view) => ({ ...view, description: view.description?.slice(0, 600) })),
      trips: [...config.trips].sort((a, b) => a.from.localeCompare(b.from)),
      calendars: config.calendars,
      profile: config.profile,
      home: config.home,
      lastFetch: config.lastFetch,
      fetching: fetching !== null,
      untriaged: views.filter(needsTriage).length,
    };
    return JSON.parse(JSON.stringify(result)) as Snapshot;
  }

  /** Worth the agent's time: not rated, not ruled out by the default score, and not handled by a rule. */
  function needsTriage(view: EventView): boolean {
    if (view.score !== undefined || view.state === "hidden") return false;
    // What the user saved or registered for always gets a score and a description.
    if (view.state === "saved" || view.state === "going") return true;
    if (view.eff === 0) return false;
    if (view.source === "aideadlines") return false;
    if (view.source === "ra") return Boolean(view.tags?.includes("pick") || view.tags?.includes("popular"));
    if (view.tripId || view.zone === "home" || view.zone === "near") return true;
    return view.eff >= 2 && view.zone !== "world";
  }

  /** Nearby and trip events first, then the rest of Germany, online, Europe. */
  function triageRank(view: EventView): number {
    if (view.tripId) return 0;
    if (view.zone === "home") return 0;
    if (view.zone === "near") return 1;
    if (view.zone === "germany") return 2;
    if (view.zone === "online") return 3;
    return 4;
  }

  function triageLine(view: EventView): string {
    const facts = [view.source, view.host, priceText(view), view.guests ? `${view.guests} going` : "", view.tags?.length ? `tags: ${view.tags.join(", ")}` : "", view.tripId ? "during a trip" : "", view.conflictTripId ? "overlaps a trip" : ""]
      .filter(Boolean)
      .join("; ");
    return `${view.id} | ${whenText(view)} | ${whereText(view)} | [${view.category}?] ${view.title} | ${facts}${view.description ? ` | ${view.description.slice(0, 420)}` : " | (no text from the source)"} | ${view.url}`;
  }

  // --- fetch -----------------------------------------------------------------
  type FetchReport = { at: string; added: Event[]; sources: Record<string, z.infer<typeof sourceRunSchema> & { notes: string[] }> };
  let fetching: Promise<FetchReport> | null = null;
  const stop = new AbortController();
  bb.onDispose(() => stop.abort());

  function runFetch(only?: readonly string[]): Promise<FetchReport> {
    if (fetching) return fetching;
    const job = (async (): Promise<FetchReport> => {
      const now = new Date();
      const result = await runSources({
        now,
        home: config.home,
        trips: config.trips,
        calendars: config.calendars,
        only,
        signal: stop.signal,
        stored: (key) => {
          const event = events.get(keptAs.get(key) ?? key);
          return event ? { description: event.description, score: event.score, folded: keptAs.has(key) } : undefined;
        },
        lacking: (source) => {
          const day = localDate(now);
          return [...events.values()]
            .filter((event) => event.source === source && !event.description && (event.state === "saved" || event.state === "going") && isUpcoming(event, day))
            .map((event) => ({ key: event.key, url: event.url }));
        },
      });
      return serialized(async () => {
        const upserted = upsert(result.events, now);
        const folded = dedupe(now);
        // A new listing that turned out to be a duplicate is not a new event.
        const added = upserted.added.filter((event) => events.has(event.key));
        for (const event of added) {
          const run = result.runs[event.source];
          if (run) run.added++;
        }
        const removed = [...folded.removed, ...prune(now)];
        const changed = [...upserted.changed, ...folded.changed].filter((event) => events.get(event.key) !== undefined).map((event) => events.get(event.key)!);
        save(changed, removed);
        // A partial run keeps the other sources' last results.
        const sources = { ...(only?.length ? config.lastFetch?.sources : {}), ...Object.fromEntries(Object.entries(result.runs).map(([id, run]) => [id, { ok: run.ok, found: run.found, added: run.added, ms: run.ms, error: run.error }])) };
        await saveConfig({ ...config, lastFetch: { at: now.toISOString(), added: added.length, sources } });
        bb.log.info(`fetch: ${result.events.length} seen, ${added.length} new, ${folded.removed.length} duplicates folded, ${removed.length - folded.removed.length} past removed`);
        return { at: now.toISOString(), added, sources: result.runs };
      });
    })();
    fetching = job;
    publish();
    void job
      .catch((error) => bb.log.warn(`fetch failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        fetching = null;
        publish();
      });
    return job;
  }

  // --- trips -----------------------------------------------------------------
  function makeTrip(input: { city: string; from: string; to: string; label?: string; country?: string; lat?: number; lon?: number }, by: Trip["by"]): Trip {
    const day = today();
    const from = resolveDate(input.from, day);
    const to = resolveDate(input.to, day);
    if (to < from) throw new EventsError("the trip ends before it starts", "bad_dates");
    const city = findCity(input.city);
    const id = `t${createHash("sha1").update(`${input.city.toLowerCase()}|${from}|${to}`).digest("hex").slice(0, 5)}`;
    return tripSchema.parse({
      id,
      city: city?.name ?? input.city.trim(),
      country: input.country ?? city?.country,
      lat: input.lat ?? city?.lat,
      lon: input.lon ?? city?.lon,
      from,
      to,
      label: input.label?.trim() || undefined,
      by,
    });
  }

  async function addTrip(trip: Trip) {
    await saveConfig({ ...config, trips: [...config.trips.filter((item) => item.id !== trip.id), trip] });
  }

  const tripLine = (trip: Trip) => `${trip.id}  ${trip.from} … ${trip.to}  ${trip.city}${trip.label ? ` — ${trip.label}` : ""}${trip.lat === undefined ? "  (no coordinates: pass --lat/--lon so that sources can search there)" : ""}`;

  // --- followed calendars --------------------------------------------------------
  const calendarLine = (calendar: Calendar) => `${calendar.id}  ${calendar.name}${calendar.slug ? `  https://luma.com/${calendar.slug}` : ""}  (added by ${calendar.by})`;

  /**
   * The calendar a reference names: an event id of the feed (its organiser's
   * calendar), a Luma calendar id, or a Luma address of a calendar or event.
   */
  async function resolveCalendar(reference: string, name: string | undefined): Promise<{ id: string; name: string; slug?: string }> {
    const value = reference.trim();
    const key = keyById.get(value);
    if (key) {
      const event = events.get(key)!;
      if (!event.calendarId) throw new EventsError(`${event.id} has no organiser calendar`, "no_calendar", "Only Luma events of a calendar have one; a personal event does not. Pass the calendar's luma.com address instead.");
      return { id: event.calendarId, name: name ?? event.calendarName ?? event.host ?? event.calendarId };
    }
    if (/^cal-[A-Za-z0-9]+$/.test(value)) return { id: value, name: name ?? value };
    const found = await readLumaCalendar(value, { now: new Date(), home: config.home, trips: config.trips, signal: stop.signal }).catch(() => null);
    if (!found) throw new EventsError(`no Luma calendar behind "${value.slice(0, 80)}"`, "calendar_not_found", "Pass an event id of the feed, a luma.com address of a calendar or of one of its events, or a cal-… id.");
    return { ...found, name: name ?? found.name };
  }

  async function follow(found: { id: string; name: string; slug?: string }, by: Calendar["by"]): Promise<Calendar> {
    const known = config.calendars.find((calendar) => calendar.id === found.id);
    if (known) return known;
    if (config.calendars.length >= CALENDARS_MAX) throw new EventsError(`${CALENDARS_MAX} calendars are followed already`, "too_many", "Remove one with `bb events calendar remove <id>`.");
    const calendar = calendarSchema.parse({ ...found, by, addedAt: new Date().toISOString() });
    await saveConfig({ ...config, calendars: [...config.calendars, calendar] });
    return calendar;
  }

  // --- registration ------------------------------------------------------------
  async function register(id: string): Promise<string> {
    const event = find(id);
    if (event.reg?.threadId && event.reg.status === "requested") return event.reg.threadId;
    const { registerProject, registerHowTo } = await settings.get();
    const projects = (await bb.sdk.projects.list({ includePersonal: true })) as Array<{ id: string; name?: string; kind?: string }>;
    const project = projects.find((p) => p.id === registerProject) ?? projects.find((p) => p.name?.toLowerCase() === "daily") ?? projects.find((p) => p.kind === "personal");
    if (!project) throw new EventsError("no project for the registration thread", "no_project", "Pick one in Settings → Installed plugins → Events.");
    const view = viewOf(event, config, new Date());
    const prompt = [
      "Зарегистрируй меня на событие (запрос со страницы Events).",
      "",
      `Событие: ${view.title}`,
      `Ссылка: ${view.url}`,
      `Когда: ${whenText(view)}. Где: ${whereText(view)}.${priceText(view) ? ` Условия: ${priceText(view)}.` : ""}`,
      `ID в Events: ${view.id}`,
      "",
      "Как действовать:",
      registerHowTo,
      `4. Запиши итог: \`bb events reg ${view.id} --status registered|pending|waitlist|declined --note "…"\`. Если регистрация прошла — ещё \`bb events mark going ${view.id}\`.`,
      "5. Ответь одной-двумя строками: что получилось и что нужно от меня. Ничего не оплачивай без моего «да».",
    ].join("\n");
    const thread = await bb.sdk.threads.spawn({
      projectId: project.id,
      environment: project.kind === "personal" ? { type: "host", workspace: { type: "personal" } } : { type: "project-default" },
      title: `Регистрация: ${view.title}`.slice(0, 80),
      prompt,
    });
    save([put({ ...event, state: event.state === "hidden" ? "none" : event.state, reg: { status: "requested", threadId: thread.id, at: new Date().toISOString() } })]);
    return thread.id;
  }

  // --- RPC -----------------------------------------------------------------
  const asRpcError = (error: unknown) => (error instanceof EventsError ? new Error(`${error.message}${error.hint ? `. ${error.hint}` : ""}`) : error);
  const rpc = async <T>(body: () => Promise<T>): Promise<T> => {
    try {
      return await body();
    } catch (error) {
      throw asRpcError(error);
    }
  };

  bb.rpc.register(rpcContract, {
    snapshot: async () => snapshot(),
    setState: ({ id, state }) =>
      rpc(() =>
        serialized(async () => {
          save([put({ ...find(id), state })]);
          return { ok: true as const };
        }),
      ),
    register: ({ id }) => rpc(() => serialized(async () => ({ threadId: await register(id) }))),
    refresh: async () => {
      const started = fetching === null;
      void runFetch().catch(() => undefined);
      return { started };
    },
    addTrip: (input) =>
      rpc(() =>
        serialized(async () => {
          await addTrip(makeTrip(input, "user"));
          return { ok: true as const };
        }),
      ),
    removeTrip: ({ id }) =>
      rpc(() =>
        serialized(async () => {
          await saveConfig({ ...config, trips: config.trips.filter((trip) => trip.id !== id) });
          return { ok: true as const };
        }),
      ),
    followCalendar: ({ eventId, address }) =>
      rpc(async () => {
        const reference = eventId ?? address;
        if (!reference) throw new EventsError("nothing to follow", "no_reference");
        const found = await resolveCalendar(reference, undefined);
        return serialized(async () => ({ name: (await follow(found, "user")).name }));
      }),
    unfollowCalendar: ({ id }) =>
      rpc(() =>
        serialized(async () => {
          await saveConfig({ ...config, calendars: config.calendars.filter((calendar) => calendar.id !== id) });
          return { ok: true as const };
        }),
      ),
    setProfile: (input) =>
      rpc(() =>
        serialized(async () => {
          await saveConfig({ ...config, profile: { ...config.profile, ...input } });
          return { ok: true as const };
        }),
      ),
  });

  // --- CLI -----------------------------------------------------------------
  async function guard(body: () => Promise<{ exitCode: number; stdout?: string }>) {
    try {
      return await body();
    } catch (error) {
      if (error instanceof EventsError) throw new PluginCliError(error.message, { code: error.code, hint: error.hint });
      if (error instanceof z.ZodError) {
        const issue = error.issues[0];
        throw new PluginCliError(`${issue?.path.join(".") ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "invalid value"}`, { code: "invalid_value" });
      }
      throw error;
    }
  }
  const reply = (json: boolean, value: unknown, text: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value) : text });
  const json = { json: { type: "boolean", description: "Print JSON" } } as const;
  const splitIds = (values: readonly string[]) => values.flatMap((value) => value.split(/[\s,]+/)).map((value) => value.trim()).filter(Boolean);

  /** `2026-12-04` stays a day; `2026-12-04T18:30` is a wall-clock time in `tz`; anything with a zone is an instant. */
  function parseWhen(input: string, tz: string | undefined): string {
    const value = input.trim();
    if (isDateOnly(value)) return value;
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(value)) return zonedToInstant(value, tz);
    const instant = Date.parse(value);
    if (Number.isNaN(instant)) throw new EventsError(`not a date: ${input}`, "bad_date", "Use YYYY-MM-DD, YYYY-MM-DDTHH:MM (local time of the venue) or a full ISO date-time.");
    return new Date(instant).toISOString();
  }

  const eventOptions = {
    title: { type: "string", description: "Event name (max 240 chars)" },
    url: { type: "string", description: "The event's own page or its registration page" },
    start: { type: "string", description: "YYYY-MM-DD for an all-day event, or YYYY-MM-DDTHH:MM in the venue's local time" },
    end: { type: "string", description: "Same formats as --start" },
    tz: { type: "string", description: "IANA zone of the venue for local times (default Europe/Berlin)" },
    city: { type: "string", description: "City name, e.g. Hamburg" },
    country: { type: "string", description: "Country name or ISO code, e.g. DE" },
    venue: { type: "string", description: "Venue name" },
    online: { type: "boolean", description: "An online event" },
    host: { type: "string", aliases: ["organizer", "organiser"], description: "Who runs it" },
    price: { type: "string", description: "Free text, e.g. '25 €' or 'от 15 €'; pass --free for free events" },
    free: { type: "boolean", description: "Free to attend" },
    category: { type: "enum", values: CATEGORIES, description: "career, hackathon, conference (also schools), meetup, party, music (concerts, festivals), fun (stand-up, quizzes, board games), culture, sport, other" },
    description: { type: "string", description: "One or two sentences (max 700 chars)" },
    deadline: { type: "string", description: "Last day to register, apply or submit: YYYY-MM-DD; '' clears it" },
    "deadline-label": { type: "string", description: "What the deadline is for, e.g. 'заявка', 'ранние билеты' (max 60 chars)" },
    score: { type: "integer", min: 0, max: 3, description: "0 hide, 1 maybe, 2 good, 3 do not miss" },
    why: { type: "string", description: "One short line in Russian: why this score (max 200 chars)" },
    about: { type: "string", description: "One or two sentences in Russian about what the event is (max 320 chars); '' clears it" },
  } as const;

  type EventOptions = { [K in keyof typeof eventOptions]?: (typeof eventOptions)[K]["type"] extends "boolean" ? boolean : (typeof eventOptions)[K]["type"] extends "integer" ? number : string };

  function applyOptions(base: Event, options: EventOptions, now: Date): Event {
    const tz = options.tz ?? base.tz;
    const next: Event = { ...base };
    if (options.title !== undefined) next.title = options.title;
    if (options.url !== undefined) next.url = options.url;
    if (options.tz !== undefined) next.tz = options.tz;
    if (options.start !== undefined) next.start = parseWhen(options.start, tz);
    if (options.end !== undefined) next.end = options.end === "" ? undefined : parseWhen(options.end, tz);
    if (options.city !== undefined) next.city = options.city || undefined;
    if (options.country !== undefined) next.country = options.country || undefined;
    if (options.venue !== undefined) next.venue = options.venue || undefined;
    if (options.online) next.online = true;
    if (options.host !== undefined) next.host = options.host || undefined;
    if (options.price !== undefined) {
      next.price = options.price || undefined;
      if (options.price) next.free = false;
    }
    if (options.free) {
      next.free = true;
      next.price = undefined;
    }
    if (options.category !== undefined) next.category = options.category as Event["category"];
    if (options.description !== undefined) next.description = options.description || undefined;
    if (options.deadline !== undefined) {
      next.deadline = options.deadline === "" ? undefined : dateSchema.parse(options.deadline);
      if (!next.deadline) next.deadlineLabel = undefined;
      next.remindedAt = undefined;
    }
    if (options["deadline-label"] !== undefined) next.deadlineLabel = options["deadline-label"] || undefined;
    if (options.score !== undefined) next.score = options.score;
    if (options.why !== undefined) next.why = options.why || undefined;
    if (options.about !== undefined) next.about = options.about.trim().slice(0, 320) || undefined;
    if (options.score !== undefined || options.why !== undefined || options.category !== undefined || options.deadline !== undefined) next.triagedAt = now.toISOString();
    return next;
  }

  const listOptions = {
    zone: { type: "enum", values: [...ZONES, "trip"], description: "home, near (up to 2 h), germany, europe, world, online, or trip (in a trip city during the trip)" },
    category: { type: "enum", values: CATEGORIES, description: "Only this category" },
    state: { type: "enum", values: STATES, description: "none, saved, going or hidden" },
    search: { type: "string", aliases: ["q", "query"], description: "Words in the title, city, host or description" },
    source: { type: "string", description: `Only this source: ${SOURCES.map((source) => source.id).join(", ")}, web` },
    "min-score": { type: "integer", min: 0, max: 3, description: "Only events with this score or higher" },
    days: { type: "integer", min: 0, max: 730, description: "Only events that start within N days" },
    new: { type: "boolean", description: "Only events first seen in the last two days" },
    untriaged: { type: "boolean", description: "Only events without a triage score" },
    all: { type: "boolean", description: "Also events the feed leaves out (low score for their distance, hidden)" },
    limit: { type: "integer", min: 1, max: 500, description: "How many to print (default 60, max 500)" },
    ...json,
  } as const;

  bb.cli.register(
    defineCli({
      name: "events",
      summary: "Events worth going to: fetch from Luma, Meetup, Devpost and others, triage, add finds, trips, deadlines; shown on the Events page",
      description:
        "Sources bring events in; triage gives each a score 0–3 and a reason; the Events page shows the feed. Event ids look like e4k2p9. Dates are YYYY-MM-DD; times are local to the venue. See the events skill for the daily routine.",
      commands: {
        fetch: cliCommand({
          summary: "Read the sources now and store new events (takes up to 2 minutes)",
          options: { source: { type: "string", repeatable: true, split: ",", description: `Only these sources, comma-separated: ${SOURCES.map((source) => source.id).join(", ")}` }, ...json },
          run: ({ options }) =>
            guard(async () => {
              const unknown = options.source.filter((id) => !SOURCES.some((source) => source.id === id));
              if (unknown.length) throw new EventsError(`unknown source ${unknown.join(", ")}`, "unknown_source", "Run `bb events sources`.");
              const report = await runFetch(options.source);
              const lines = Object.entries(report.sources).map(([id, run]) => `${run.ok ? "ok  " : "FAIL"} ${id}: ${run.ok ? `${run.found} seen, ${run.added} new` : run.error} (${(run.ms / 1000).toFixed(1)} s)${run.notes.length ? `\n     ${run.notes.join("\n     ")}` : ""}`);
              const views = upcoming();
              return reply(
                options.json,
                { added: report.added.length, sources: report.sources },
                [...lines, `${report.added.length} new events. ${views.filter(needsTriage).length} wait for triage: run \`bb events triage\`.`].join("\n"),
              );
            }),
        }),
        sources: cliCommand({
          summary: "List the sources and how their last run went",
          options: json,
          run: ({ options }) =>
            guard(async () => {
              const rows = SOURCES.map((source) => ({ id: source.id, title: source.title, covers: source.covers, last: config.lastFetch?.sources[source.id] ?? null }));
              const text = rows.map((row) => `${row.id} — ${row.title}: ${row.covers}\n    last run: ${row.last ? (row.last.ok ? `${row.last.found} seen, ${row.last.added} new` : `failed: ${row.last.error}`) : "never"}`).join("\n");
              return reply(options.json, { at: config.lastFetch?.at ?? null, sources: rows }, `${text}\nLast fetch: ${config.lastFetch?.at ?? "never"}`);
            }),
        }),
        list: cliCommand({
          summary: "List upcoming events as the feed shows them; filters narrow it",
          options: listOptions,
          run: ({ options }) =>
            guard(async () => {
              const filter: Filter = {
                zone: options.zone as Filter["zone"],
                category: options.category,
                state: options.state,
                search: options.search,
                source: options.source,
                minScore: options["min-score"],
                days: options.days,
                fresh: options.new,
                untriaged: options.untriaged,
                all: options.all,
              };
              const day = today();
              const views = upcoming().filter((view) => matches(view, filter, day));
              const shown = views.slice(0, options.limit ?? 60);
              const text = shown.length ? `${shown.map(lineOf).join("\n")}${views.length > shown.length ? `\n… ${views.length - shown.length} more; raise --limit or narrow the filter` : ""}` : "No events match.";
              return reply(options.json, shown, text);
            }),
        }),
        show: cliCommand({
          summary: "Print one event in full",
          positionals: [{ name: "id", description: "Event id (e...)", required: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(async () => {
              const view = viewOf(find(positionals.id), config, new Date());
              const text = [
                lineOf(view),
                `url: ${view.url}${view.alt?.length ? `\nalso: ${view.alt.join(", ")}` : ""}`,
                view.host ? `host: ${view.host}` : "",
                view.venue ? `venue: ${view.venue}` : "",
                view.why ? `why: ${view.why}` : `not triaged; default score ${autoScore(view)}`,
                view.about ? `about: ${view.about}` : "",
                view.description ? `description: ${view.description}` : "",
                view.reg ? `registration: ${view.reg.status}${view.reg.note ? ` — ${view.reg.note}` : ""}${view.reg.threadId ? ` (thread ${view.reg.threadId})` : ""}` : "",
              ]
                .filter(Boolean)
                .join("\n");
              return reply(options.json, view, text);
            }),
        }),
        triage: cliCommand({
          summary: "List events that wait for a score, the most relevant first; rate them with `bb events rate`",
          options: { limit: { type: "integer", min: 1, max: 300, description: `How many to print (default ${TRIAGE_DEFAULT}, max 300)` }, ...json },
          run: ({ options }) =>
            guard(async () => {
              const day = today();
              const waiting = upcoming()
                .filter(needsTriage)
                .sort((a, b) => triageRank(a) - triageRank(b) || byDate(day)(a, b));
              const shown = waiting.slice(0, options.limit ?? TRIAGE_DEFAULT);
              const text = shown.length ? `${shown.map(triageLine).join("\n")}\n${waiting.length} wait in total. Read these, then rate them in one call: bb events rate '<id>=<0-3>|<category>|<why>|<about>' ... (its own reason and short description for every score 1–3)` : "Nothing waits for triage.";
              return reply(options.json, { total: waiting.length, events: shown }, text);
            }),
        }),
        rate: cliCommand({
          summary: "Score events you have read: bb events rate 'e4k2p9=3|hackathon|хакатон по LLM-агентам в часе езды|Вечер LangChain: команды собирают агента и показывают жюри' 'e77a1=0'",
          description: `At most ${RATE_MAX} events per call. A score of 1–3 needs its own reason and its own short description; a text repeated for several events is refused. Ratings are a judgement of each event against the profile: do not produce them with a script or a keyword rule (the default score already is one).`,
          positionals: [
            {
              name: "ratings",
              description:
                "<id>=<score>[|<category>[|<why>[|<about>]]] — score 0 hide, 1 maybe, 2 good, 3 do not miss; category may be empty to keep the guess; why is one short line in Russian that says what the user gets (10–200 chars); about is one or two sentences in Russian that say what the event is, from its text only (20–320 chars). Why and about are required for 1–3.",
              required: true,
              variadic: true,
            },
          ],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                if (positionals.ratings.length > RATE_MAX) {
                  throw new EventsError(`${positionals.ratings.length} ratings in one call; the limit is ${RATE_MAX}`, "too_many", "Read the events and rate them in batches. Do not generate ratings with a script.");
                }
                const now = new Date();
                type Parsed = { event: Event; score: number; category: string; why: string; about: string };
                const parsed: Parsed[] = [];
                const errors: string[] = [];
                for (const rating of positionals.ratings) {
                  const split = rating.indexOf("=");
                  const [scoreText = "", categoryText = "", whyText = "", ...rest] = rating.slice(split + 1).split("|");
                  const score = Number(scoreText.trim());
                  const category = categoryText.trim().toLowerCase();
                  const why = whyText.trim().slice(0, 200);
                  const about = rest.join("|").trim().slice(0, 320);
                  try {
                    if (split < 1 || scoreText.trim() === "" || !Number.isInteger(score) || score < 0 || score > 3) throw new EventsError(`expected <id>=<0-3>[|category[|why[|about]]], got "${rating.slice(0, 60)}"`, "bad_rating");
                    if (category && !(CATEGORIES as readonly string[]).includes(category)) throw new EventsError(`unknown category "${category}"`, "bad_category", `One of: ${CATEGORIES.join(", ")}.`);
                    const event = find(rating.slice(0, split));
                    if (score >= 1 && why.length < 10) throw new EventsError(`${event.id}: a score of ${score} needs a reason of at least 10 characters`, "no_why", "Say what the user gets from this event.");
                    if (score >= 1 && about.length < 20 && !event.about) throw new EventsError(`${event.id}: a score of ${score} needs a description of at least 20 characters as the fourth field`, "no_about", "Say in one or two sentences what the event is, from its text.");
                    parsed.push({ event, score, category, why, about });
                  } catch (error) {
                    if (!(error instanceof EventsError)) throw error;
                    errors.push(`${error.message}${error.hint ? ` (${error.hint})` : ""}`);
                  }
                }
                // One reason for several events is a template, not a judgement.
                const uses = new Map<string, number>();
                for (const item of parsed) for (const text of [item.why, item.about]) if (text) uses.set(text.toLowerCase(), (uses.get(text.toLowerCase()) ?? 0) + 1);
                const changed: Event[] = [];
                for (const item of parsed) {
                  const repeated = [item.why, item.about].find((text) => text && (uses.get(text.toLowerCase()) ?? 0) >= 3);
                  if (repeated) {
                    errors.push(`${item.event.id}: the text "${repeated.slice(0, 40)}" repeats for ${uses.get(repeated.toLowerCase())} events (write about this one)`);
                    continue;
                  }
                  changed.push(
                    put({
                      ...item.event,
                      score: item.score,
                      category: item.category ? (item.category as Event["category"]) : item.event.category,
                      why: item.why || undefined,
                      about: item.about || item.event.about,
                      triagedAt: now.toISOString(),
                    }),
                  );
                }
                if (changed.length) save(changed);
                const left = upcoming().filter(needsTriage).length;
                const text = [`Rated ${changed.length}. ${left} still wait for triage.`, ...errors.map((line) => `skipped: ${line}`)].join("\n");
                if (errors.length && !changed.length) throw new PluginCliError(errors.slice(0, 8).join("; "), { code: "bad_rating" });
                return reply(options.json, { rated: changed.length, left, errors }, text);
              }),
            ),
        }),
        retriage: cliCommand({
          summary: "Clear triage scores so that events wait for triage again: bb events retriage <id>... | --all",
          positionals: [{ name: "ids", description: "Event ids", variadic: true }],
          options: { all: { type: "boolean", description: "Every upcoming event with a triage score" }, ...json },
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const ids = splitIds(positionals.ids ?? []);
                if (!options.all && ids.length === 0) throw new EventsError("pass event ids or --all", "no_ids");
                const day = today();
                const picked = options.all ? [...events.values()].filter((event) => event.score !== undefined && isUpcoming(event, day)) : ids.map(find);
                const changed = picked.map((event) => put({ ...event, score: undefined, why: undefined, triagedAt: undefined }));
                if (changed.length) save(changed);
                const left = upcoming().filter(needsTriage).length;
                return reply(options.json, { cleared: changed.length, left }, `Cleared ${changed.length} scores. ${left} wait for triage.`);
              }),
            ),
        }),
        add: cliCommand({
          summary: "Add an event found on the web: bb events add --url ... --title ... --start 2027-03-06 --city Berlin --category conference; a Luma page needs only --url",
          description: "For a luma.com (or lu.ma) event page the title, the time, the place and the text are read from the page, so pass only --url and your --score, --why, --about. For any other page --title and --start are required.",
          options: { ...eventOptions, url: { ...eventOptions.url, required: true }, ...json },
          run: ({ options }) =>
            guard(async () => {
              const now = new Date();
              const url = z.string().url().parse(options.url);
              // Read the page before the write queue: a slow site must not hold other writes.
              const fromLuma = lumaLinks(url).length && !(options.title && options.start) ? await readLumaPage(url, { now, home: config.home, trips: config.trips, signal: stop.signal }).catch(() => null) : null;
              if (!fromLuma && !(options.title && options.start)) {
                throw new EventsError(lumaLinks(url).length ? "the Luma page could not be read" : "--title and --start are required for this page", "missing_fields", "Pass --title and --start (YYYY-MM-DD or YYYY-MM-DDTHH:MM).");
              }
              return serialized(async () => {
                const stamp = now.toISOString();
                const key = fromLuma?.key ?? `web:${createHash("sha1").update(pageKey(url)).digest("hex").slice(0, 16)}`;
                const page = pageKey(url);
                const known = events.get(keptAs.get(key) ?? key) ?? [...events.values()].find((event) => [event.url, ...(event.alt ?? [])].some((other) => pageKey(other) === page));
                const base: Event =
                  known ??
                  (fromLuma
                    ? { ...fromLuma, id: idFor(key), state: "none", firstSeen: stamp, lastSeen: stamp }
                    : { key, source: "web", id: idFor(key), url, title: options.title!, start: parseWhen(options.start!, options.tz), online: false, state: "none", firstSeen: stamp, lastSeen: stamp });
                // The address of a known event stays: `--url` only found it.
                const event = applyOptions({ ...base, lastSeen: stamp }, { ...options, url: known || fromLuma ? undefined : options.url }, now);
                const stored = put(event);
                // The same event may already be here from a source: then the two become one.
                const folded = dedupe(now);
                save([stored, ...folded.changed].filter((item) => events.has(item.key)).map((item) => events.get(item.key)!), folded.removed);
                const kept = events.get(keptAs.get(stored.key) ?? stored.key) ?? stored;
                const note = kept.key !== stored.key ? `Already known: folded into ${kept.id}.\n` : folded.removed.length ? `Folded ${folded.removed.length} duplicate(s) into it.\n` : "";
                return reply(options.json, kept, `${note}${known ? "Updated" : "Added"} ${lineOf(viewOf(kept, config, now))}`);
              });
            }),
        }),
        edit: cliCommand({
          summary: "Change an event's fields, score, category or deadline",
          positionals: [{ name: "id", description: "Event id (e...)", required: true }],
          options: { ...eventOptions, ...json },
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const now = new Date();
                const event = put(applyOptions(find(positionals.id), options, now));
                save([event]);
                return reply(options.json, event, `Edited ${lineOf(viewOf(event, config, now))}`);
              }),
            ),
        }),
        mark: cliCommand({
          summary: "Set the user's decision: bb events mark saved|going|hidden|none <id>...",
          positionals: [
            { name: "state", description: "saved (interesting), going, hidden (never show), none (clear)", required: true },
            { name: "ids", description: "Event ids", required: true, variadic: true },
          ],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const state = z.enum(STATES).parse(positionals.state);
                const changed = splitIds(positionals.ids).map((id) => put({ ...find(id), state }));
                save(changed);
                return reply(options.json, changed, changed.map((event) => `${event.id} → ${state}: ${event.title}`).join("\n"));
              }),
            ),
        }),
        reg: cliCommand({
          summary: "Record how a registration went: bb events reg <id> --status registered|pending|waitlist|declined",
          positionals: [{ name: "id", description: "Event id (e...)", required: true }],
          options: {
            status: { type: "enum", values: [...REG_STATUSES, "none"], required: true, description: "registered, pending (waits for the host), waitlist, declined, requested (an agent works on it), none (clear)" },
            note: { type: "string", description: "A short note, e.g. 'нужно подтвердить телефон' (max 200 chars)" },
            ...json,
          },
          run: ({ positionals, options }, ctx) =>
            guard(() =>
              serialized(async () => {
                const event = find(positionals.id);
                const next = put({
                  ...event,
                  reg: options.status === "none" ? undefined : { status: options.status, threadId: event.reg?.threadId, note: options.note?.slice(0, 200), at: new Date().toISOString(), by: ctx.threadId ? "agent" : "user" },
                });
                save([next]);
                return reply(options.json, next, `${next.id} registration: ${options.status}`);
              }),
            ),
        }),
        "reg-sync": cliCommand({
          summary: "Apply the user's own list of registrations on a site: bb events reg-sync --site luma --data '<json>'",
          description:
            "The list must be the whole list of upcoming registrations on that site: an event whose status came from an earlier sync and that is no longer in it loses the status. An event the feed does not have yet is added. A registered event becomes 'going', a pending or waitlisted one 'saved'. The script scripts/luma-registrations.py of the events skill reads the list from the signed-in browser and calls this command.",
          options: {
            site: { type: "enum", values: ["luma"], required: true, description: "The site the list is from" },
            data: { type: "string", required: true, description: "JSON array of {key, url, title, start, end?, tz?, city?, country?, lat?, lon?, online?, host?, status}; status is registered, pending, waitlist or declined; at most 300 items" },
            ...json,
          },
          run: ({ options }) =>
            guard(() =>
              serialized(async () => {
                let input: unknown;
                try {
                  input = JSON.parse(options.data);
                } catch {
                  throw new EventsError("--data is not JSON", "bad_data");
                }
                const list = z.array(registrationSchema).max(300).parse(input);
                const now = new Date();
                const stamp = now.toISOString();
                const day = localDate(now);
                const byPage = new Map<string, Event>();
                for (const event of events.values()) for (const url of [event.url, ...(event.alt ?? [])]) byPage.set(pageKey(url), event);
                const seen = new Set<string>();
                const changed = new Map<string, Event>();
                const lines: string[] = [];
                let added = 0;
                for (const { status, ...raw } of list) {
                  let event = events.get(keptAs.get(raw.key) ?? raw.key) ?? byPage.get(pageKey(raw.url));
                  const fresh = !event;
                  if (!event) {
                    if (!isUpcoming(raw, day)) continue;
                    event = put({ ...raw, source: options.site, id: idFor(raw.key), state: "none", firstSeen: stamp, lastSeen: stamp });
                    added++;
                  }
                  seen.add(event.key);
                  // Registering shows interest; a hidden event stays hidden.
                  const state = status === "registered" && (event.state === "none" || event.state === "saved") ? "going" : (status === "pending" || status === "waitlist") && event.state === "none" ? "saved" : event.state;
                  if (!fresh && event.reg?.status === status && event.reg.by === options.site && state === event.state && (event.calendarId || !raw.calendarId)) continue;
                  if (event.reg?.status !== status) lines.push(`${event.id} ${status}: ${event.title}`);
                  const next = put({
                    ...event,
                    calendarId: event.calendarId ?? raw.calendarId,
                    calendarName: event.calendarName ?? raw.calendarName,
                    state,
                    reg: { status, at: event.reg?.status === status ? event.reg.at : stamp, by: options.site, threadId: event.reg?.threadId, note: event.reg?.status === status ? event.reg.note : undefined },
                  });
                  changed.set(next.key, next);
                }
                // The list is whole: a status this site gave earlier and no longer gives is gone (the user cancelled).
                let cleared = 0;
                for (const event of [...events.values()]) {
                  if (event.reg?.by !== options.site || seen.has(event.key) || !isUpcoming(event, day)) continue;
                  const next = put({ ...event, reg: undefined });
                  changed.set(next.key, next);
                  lines.push(`${event.id} no longer registered: ${event.title}`);
                  cleared++;
                }
                const folded = dedupe(now);
                save([...changed.values(), ...folded.changed].filter((item) => events.has(item.key)).map((item) => events.get(item.key)!), folded.removed);
                const counts = { registered: 0, pending: 0, waitlist: 0, declined: 0 };
                for (const item of list) counts[item.status]++;
                const summary = `${list.length} registrations on ${options.site}: ${counts.registered} registered, ${counts.pending} pending, ${counts.waitlist} on a waitlist${counts.declined ? `, ${counts.declined} declined` : ""}. ${lines.length} changed, ${added} new in the feed, ${cleared} cleared.`;
                return reply(options.json, { total: list.length, counts, changed: lines.length, added, cleared }, [summary, ...lines].join("\n"));
              }),
            ),
        }),
        "script-path": cliCommand({
          summary: 'Print the path of a helper script of the events skill: python3 "$(bb events script-path luma-registrations)"',
          positionals: [{ name: "name", description: "luma-registrations (reads the user's Luma registrations through the bb desktop browser)", required: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(async () => {
              if (!/^[a-z0-9-]+$/.test(positionals.name)) throw new EventsError(`no script ${positionals.name}`, "script_not_found", "The only script is luma-registrations.");
              // The server runs from the plugin directory, or from its dist/ when bundled.
              const here = dirname(fileURLToPath(import.meta.url));
              const path = [here, join(here, "..")].map((base) => join(base, "skills", "events", "scripts", `${positionals.name}.py`)).find((candidate) => existsSync(candidate));
              if (!path) throw new EventsError(`no script ${positionals.name}`, "script_not_found", "The only script is luma-registrations.");
              return reply(options.json, { path }, path);
            }),
        }),
        remove: cliCommand({
          summary: "Delete events (a source may bring them back; use `mark hidden` to keep them away)",
          positionals: [{ name: "ids", description: "Event ids", required: true, variadic: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const removed = splitIds(positionals.ids).map(find);
                for (const event of removed) drop(event);
                save([], removed);
                return reply(options.json, removed.map((event) => event.id), removed.map((event) => `Removed ${event.id}: ${event.title}`).join("\n"));
              }),
            ),
        }),
        merge: cliCommand({
          summary: "Fold duplicates into one event: bb events merge <keep-id> <duplicate-id>...",
          positionals: [
            { name: "keep", description: "The event to keep (its page stays the main link)", required: true },
            { name: "duplicates", description: "Events that are the same real event", required: true, variadic: true },
          ],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                let keep = find(positionals.keep);
                const removed: Event[] = [];
                for (const id of splitIds(positionals.duplicates)) {
                  const dup = find(id);
                  if (dup.key === keep.key) continue;
                  drop(dup);
                  keep = put(mergeEvents(keep, dup));
                  removed.push(dup);
                }
                save([keep], removed);
                return reply(options.json, keep, `Folded ${removed.length} into ${lineOf(viewOf(keep, config, new Date()))}`);
              }),
            ),
        }),
        dedupe: cliCommand({
          summary: "Find and fold duplicates now (every fetch does it too); prints what was folded",
          options: json,
          run: ({ options }) =>
            guard(() =>
              serialized(async () => {
                const folded = dedupe(new Date());
                save(folded.changed, folded.removed);
                const lines = folded.removed.map((event) => `${event.source}: ${event.title} → ${events.get(keptAs.get(event.key) ?? "")?.id ?? "?"}`);
                return reply(options.json, { folded: folded.removed.length, removed: folded.removed.map((event) => event.key) }, lines.length ? `Folded ${lines.length}:\n${lines.join("\n")}` : "No duplicates.");
              }),
            ),
        }),
        "trip list": cliCommand({
          summary: "List trips: events in a trip's city during the trip get their own block",
          options: json,
          run: ({ options }) => guard(async () => reply(options.json, config.trips, config.trips.length ? config.trips.map(tripLine).join("\n") : "No trips.")),
        }),
        "trip add": cliCommand({
          summary: "Add a trip: bb events trip add --city Paris --from 2026-12-08 --to 2026-12-16 --label NeurIPS",
          options: {
            city: { type: "string", required: true, description: "City name" },
            from: { type: "string", required: true, description: "First day there: YYYY-MM-DD" },
            to: { type: "string", required: true, description: "Last day there: YYYY-MM-DD" },
            label: { type: "string", description: "What the trip is for (max 80 chars)" },
            country: { type: "string", description: "ISO code, for a city the plugin does not know" },
            lat: { type: "string", description: "Latitude, for a city the plugin does not know" },
            lon: { type: "string", description: "Longitude, for a city the plugin does not know" },
            ...json,
          },
          run: ({ options }, ctx) =>
            guard(() =>
              serialized(async () => {
                const trip = makeTrip({ city: options.city, from: options.from, to: options.to, label: options.label, country: options.country, lat: options.lat ? Number(options.lat) : undefined, lon: options.lon ? Number(options.lon) : undefined }, ctx.threadId ? "agent" : "user");
                await addTrip(trip);
                return reply(options.json, trip, `Added trip ${tripLine(trip)}\nRun \`bb events fetch\` to search that city.`);
              }),
            ),
        }),
        "trip remove": cliCommand({
          summary: "Remove a trip",
          positionals: [{ name: "id", description: "Trip id (t...)", required: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                if (!config.trips.some((trip) => trip.id === positionals.id)) throw new EventsError(`no trip ${positionals.id}`, "trip_not_found", "Run `bb events trip list`.");
                await saveConfig({ ...config, trips: config.trips.filter((trip) => trip.id !== positionals.id) });
                return reply(options.json, { removed: positionals.id }, `Removed trip ${positionals.id}.`);
              }),
            ),
        }),
        "calendar list": cliCommand({
          summary: "List the organisers' calendars the user follows: all their events come into the feed, online ones too",
          options: json,
          run: ({ options }) => guard(async () => reply(options.json, config.calendars, config.calendars.length ? config.calendars.map(calendarLine).join("\n") : "No calendars are followed.")),
        }),
        "calendar add": cliCommand({
          summary: "Follow a Luma calendar: bb events calendar add <event id | luma.com address of a calendar or of its event | cal-… id>",
          description: `At most ${CALENDARS_MAX} calendars. Follow a calendar when its organiser runs events on the user's topics again and again (a lab's talks, a reading group, a hackathon series). Its events in Europe and its online events then come in with every fetch.`,
          positionals: [{ name: "calendar", description: "An event id of the feed (follows its organiser), a luma.com address, or a cal-… id", required: true }],
          options: { name: { type: "string", description: "Name to show, when the page gives none (max 120 chars)" }, ...json },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const found = await resolveCalendar(positionals.calendar, options.name);
              return serialized(async () => {
                const had = config.calendars.some((calendar) => calendar.id === found.id);
                const calendar = await follow(found, ctx.threadId ? "agent" : "user");
                return reply(options.json, calendar, `${had ? "Already followed" : "Now following"}: ${calendarLine(calendar)}${had ? "" : "\nRun `bb events fetch --source luma` to read its events."}`);
              });
            }),
        }),
        "calendar remove": cliCommand({
          summary: "Stop following a calendar (its events already in the feed stay)",
          positionals: [{ name: "id", description: "Calendar id (cal-…)", required: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                if (!config.calendars.some((calendar) => calendar.id === positionals.id)) throw new EventsError(`calendar ${positionals.id} is not followed`, "calendar_not_found", "Run `bb events calendar list`.");
                await saveConfig({ ...config, calendars: config.calendars.filter((calendar) => calendar.id !== positionals.id) });
                return reply(options.json, { removed: positionals.id }, `Stopped following ${positionals.id}.`);
              }),
            ),
        }),
        "profile show": cliCommand({
          summary: "Print the interest profile triage scores against, and what the user saved and hid",
          options: json,
          run: ({ options }) =>
            guard(async () => {
              const all = [...events.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
              const liked = all.filter((event) => event.state === "saved" || event.state === "going").slice(0, 40);
              const hidden = all.filter((event) => event.state === "hidden").slice(0, 40);
              const name = (event: Event) => `  [${event.category ?? "?"}] ${event.title}${event.city ? ` — ${event.city}` : ""}`;
              const text = [
                `Home: ${config.home.city}`,
                `Professional: ${config.profile.professional}`,
                `Leisure: ${config.profile.leisure}`,
                `Notes from past choices: ${config.profile.notes || "(none yet)"}`,
                `Saved or going (${liked.length}):`,
                ...(liked.length ? liked.map(name) : ["  (none yet)"]),
                `Hidden by the user (${hidden.length}):`,
                ...(hidden.length ? hidden.map(name) : ["  (none yet)"]),
              ].join("\n");
              return reply(options.json, { home: config.home, profile: config.profile, liked, hidden }, text);
            }),
        }),
        "profile set": cliCommand({
          summary: "Change the interest profile",
          options: {
            professional: { type: "string", description: "Professional interests (max 1500 chars)" },
            leisure: { type: "string", description: "Leisure interests (max 1500 chars)" },
            notes: { type: "string", description: "What the user's saves and hides show, in a few lines (max 1500 chars)" },
            ...json,
          },
          constraints: [{ kind: "at-least-one", options: ["professional", "leisure", "notes"] }],
          run: ({ options }) =>
            guard(() =>
              serialized(async () => {
                const profile = profileSchema.parse({
                  professional: options.professional ?? config.profile.professional,
                  leisure: options.leisure ?? config.profile.leisure,
                  notes: options.notes ?? config.profile.notes,
                });
                await saveConfig({ ...config, profile });
                return reply(options.json, profile, "Profile saved.");
              }),
            ),
        }),
        digest: cliCommand({
          summary: "Text for Telegram: top new events, deadlines within 3 days, weekend picks on Thursdays; empty when there is nothing",
          options: { mark: { type: "boolean", description: "Remember what was announced, so the next digest does not repeat it" }, ...json },
          run: ({ options }) =>
            guard(() =>
              serialized(async () => {
                const now = new Date();
                const digest = buildDigest(upcoming(now), now);
                if (options.mark && (digest.newIds.length || digest.deadlineIds.length)) {
                  const stamp = now.toISOString();
                  const changed = [...digest.newIds.map((id) => put({ ...find(id), digestedAt: stamp })), ...digest.deadlineIds.map((id) => put({ ...find(id), remindedAt: stamp }))];
                  save(changed);
                }
                return reply(options.json, digest, digest.text);
              }),
            ),
        }),
        status: cliCommand({
          summary: "Counts: upcoming, in the feed, new, waiting for triage, saved, deadlines",
          options: json,
          run: ({ options }) =>
            guard(async () => {
              const views = upcoming();
              const counts = {
                upcoming: views.length,
                inFeed: views.filter((view) => view.fits).length,
                new: views.filter((view) => view.fresh && view.fits).length,
                untriaged: views.filter(needsTriage).length,
                saved: views.filter((view) => view.state === "saved").length,
                going: views.filter((view) => view.state === "going").length,
                deadlines: views.filter((view) => view.deadlineIn !== null && view.state !== "hidden" && view.eff >= 2).length,
                trips: config.trips.length,
                lastFetch: config.lastFetch?.at ?? null,
              };
              return reply(options.json, counts, Object.entries(counts).map(([name, value]) => `${name}: ${value ?? "never"}`).join("\n"));
            }),
        }),
      },
    }),
  );

  bb.log.info(`loaded ${events.size} events, ${config.trips.length} trips`);
}
