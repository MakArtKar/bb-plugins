// bb-plugin-events — the Events page.
//
// Tabs: "Лента" (the feed with search, place and category filters, grouped by
// week or by score), "Сохранённые", "Дедлайны", "Поездки", "Настройки" (the
// interest profile and the sources). The server's "events-changed" signal
// refreshes the page after every fetch, triage or click.
//
// Links to event pages are `UrlLink`s: bb opens them in its own Browser tab
// beside this page when the client's "Open links in the in-app browser"
// setting is on, and in the system browser otherwise.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { definePluginApp, UrlLink, useBbNavigate, useRealtime, useRpc, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract, Snapshot } from "./server";
import {
  addDays,
  blurbOf,
  byDate,
  calendarLink,
  CATEGORIES,
  CATEGORY_LABEL,
  dateRange,
  localTime,
  matches,
  monthName,
  priceText,
  REG_LABEL,
  shortDate,
  sortDay,
  stars,
  weekday,
  weekdayName,
  whereText,
  ZONE_LABEL,
  zoneOf,
  type Category,
  type EventView,
  type Filter,
  type State,
  type Trip,
  type Zone,
} from "./src/model";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

const CHANGED = "events-changed";
const PAGE_PATH = "events";
const PANEL_ID = "events";
const FILTERS_KEY = "bb-events:filters";
const BLURBS_KEY = "bb-events:blurbs";

// Categorical slots (a validated set, light and dark). A category keeps its
// slot; the label next to the dot carries the meaning, the colour only helps.
const PALETTE_CSS = `
.ev-root{--ev-career:#2a78d6;--ev-hackathon:#eb6834;--ev-conference:#6250d6;--ev-meetup:#1baf7a;--ev-party:#e87ba4;--ev-music:#eda100;--ev-fun:#e34948;--ev-culture:#008300;
--ev-sport:color-mix(in srgb,currentColor 55%,transparent);--ev-other:color-mix(in srgb,currentColor 30%,transparent)}
.dark .ev-root,[data-theme="dark"] .ev-root{--ev-career:#3987e5;--ev-hackathon:#d95926;--ev-conference:#9085e9;--ev-meetup:#199e70;--ev-party:#d55181;--ev-music:#c98500;--ev-fun:#e66767;--ev-culture:#008300}
`;

const TABS = [
  { id: "", title: "Лента" },
  { id: "saved", title: "Сохранённые" },
  { id: "deadlines", title: "Дедлайны" },
  { id: "trips", title: "Поездки" },
  { id: "settings", title: "Настройки" },
] as const;

const ZONE_CHIPS: Array<{ id: Zone | "trip"; label: string }> = [
  { id: "home", label: ZONE_LABEL.home },
  { id: "near", label: ZONE_LABEL.near },
  { id: "germany", label: ZONE_LABEL.germany },
  { id: "europe", label: ZONE_LABEL.europe },
  { id: "trip", label: "✈ В поездках" },
  { id: "online", label: ZONE_LABEL.online },
];

const SOURCE_LABEL: Record<string, string> = { luma: "Luma", meetup: "Meetup", devpost: "Devpost", mlh: "MLH", ra: "Resident Advisor", confs: "confs.tech", aideadlines: "AI deadlines", web: "веб-поиск" };

type Sort = "date" | "score";
type Filters = { search: string; zone: Zone | "trip" | null; category: Category | null; freeOnly: boolean; all: boolean; sort: Sort };
const NO_FILTERS: Filters = { search: "", zone: null, category: null, freeOnly: false, all: false, sort: "date" };

// --- data -------------------------------------------------------------------

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function useSnapshot() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    rpc.call("snapshot", {}).then(
      (result) => {
        setSnapshot(result);
        setError(null);
      },
      (cause) => setError(errorText(cause)),
    );
  }, [rpc]);
  useEffect(() => refetch(), [refetch]);
  useRealtime(CHANGED, () => refetch());
  // The day changes while the page stays open.
  useEffect(() => {
    const timer = setInterval(refetch, 30 * 60_000);
    return () => clearInterval(timer);
  }, [refetch]);
  return { snapshot, error, setError };
}

function useStoredFilters(): [Filters, (patch: Partial<Filters>) => void] {
  const [filters, setFilters] = useState<Filters>(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(FILTERS_KEY) ?? "null") as Partial<Filters> | null;
      return stored && typeof stored === "object" ? { ...NO_FILTERS, ...stored, search: "" } : NO_FILTERS;
    } catch {
      return NO_FILTERS;
    }
  });
  const update = useCallback((patch: Partial<Filters>) => {
    setFilters((current) => {
      const next = { ...current, ...patch };
      try {
        window.localStorage.setItem(FILTERS_KEY, JSON.stringify(next));
      } catch {
        // Private mode: the filters live for this visit only.
      }
      return next;
    });
  }, []);
  return [filters, update];
}

/** Whether cards show the short description; one switch for every tab, remembered on this device. */
const BlurbContext = createContext<{ show: boolean; setShow: (show: boolean) => void }>({ show: true, setShow: () => undefined });

function useStoredBlurbs() {
  const [show, setShowState] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(BLURBS_KEY) !== "off";
    } catch {
      return true;
    }
  });
  const setShow = useCallback((next: boolean) => {
    setShowState(next);
    try {
      window.localStorage.setItem(BLURBS_KEY, next ? "on" : "off");
    } catch {
      // Private mode: the choice lives for this visit only.
    }
  }, []);
  return useMemo(() => ({ show, setShow }), [show, setShow]);
}

const toFilter = (filters: Filters): Filter => ({
  search: filters.search || undefined,
  zone: filters.zone ?? undefined,
  category: filters.category ?? undefined,
  freeOnly: filters.freeOnly,
  all: filters.all,
});

// --- small pieces -----------------------------------------------------------

function Empty({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function Chip({ active, onClick, children, title }: { active: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      onClick={onClick}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover",
        active && "border-transparent bg-foreground text-background hover:bg-foreground/90",
      )}
    >
      {children}
    </button>
  );
}

function Dot({ category }: { category: Category }) {
  return <span aria-hidden className="inline-block size-2 shrink-0 rounded-sm" style={{ background: `var(--ev-${category})` }} />;
}

function Tag({ tone = "plain", children, onClick, title }: { tone?: "plain" | "new" | "warn" | "ok"; children: ReactNode; onClick?: () => void; title?: string }) {
  const style =
    tone === "new"
      ? { background: "var(--brand, var(--primary))", color: "var(--primary-foreground, #fff)" }
      : tone === "warn"
        ? { background: "color-mix(in srgb, var(--warning, #eda100) 24%, transparent)" }
        : tone === "ok"
          ? { background: "color-mix(in srgb, var(--success, #1baf7a) 24%, transparent)" }
          : { background: "color-mix(in srgb, currentColor 10%, transparent)" };
  const className = "inline-flex items-center whitespace-nowrap rounded px-1.5 py-px text-[11px] font-medium leading-4";
  return onClick ? (
    <button type="button" title={title} onClick={onClick} className={cn(className, "hover:underline")} style={style}>
      {children}
    </button>
  ) : (
    <span title={title} className={className} style={style}>
      {children}
    </span>
  );
}

const daysLeft = (days: number) => (days === 0 ? "сегодня" : days === 1 ? "завтра" : `через ${days} дн.`);

// --- event card ---------------------------------------------------------------

type Actions = {
  setState: (id: string, state: State) => void;
  register: (id: string) => void;
  openThread: (threadId: string) => void;
  /** Follow the organiser's calendar of an event. */
  follow: (eventId: string) => void;
  /** Ids of the calendars the user follows. */
  followed: ReadonlySet<string>;
  busy: string | null;
};

function DateBlock({ view, today }: { view: EventView; today: string }) {
  // An event that already runs (a long online hackathon) shows its last day.
  const running = view.from < today && view.to > today;
  const day = running ? view.to : view.from < today ? today : view.from;
  return (
    <div className="w-11 shrink-0 text-center leading-tight">
      <div className="text-[11px] uppercase text-muted-foreground">{running ? "до" : weekdayName(day)}</div>
      <div className="text-xl font-semibold tabular-nums">{Number(day.slice(8, 10))}</div>
      <div className="text-[11px] uppercase text-muted-foreground">{monthName(day)}</div>
    </div>
  );
}

function EventCard({ view, today, trips, actions, emphasis }: { view: EventView; today: string; trips: readonly Trip[]; actions: Actions; emphasis?: "deadline" }) {
  const [open, setOpen] = useState(false);
  const blurbs = useContext(BlurbContext);
  const blurb = blurbOf(view);
  const conflict = view.conflictTripId ? trips.find((trip) => trip.id === view.conflictTripId) : undefined;
  const price = priceText(view);
  const multiDay = view.from !== view.to;
  const meta = [
    multiDay ? dateRange(view.from, view.to) : view.time,
    whereText(view),
    SOURCE_LABEL[view.source] ?? view.source,
    price,
    view.guests && view.guests >= 10 ? `${view.guests} участников` : "",
  ].filter(Boolean);
  const toggle = (state: State) => actions.setState(view.id, view.state === state ? "none" : state);
  return (
    <article
      className={cn("flex flex-wrap gap-x-3 gap-y-2 rounded-lg border border-border bg-card px-3 py-2.5 sm:flex-nowrap", view.state === "hidden" && "opacity-60")}
      onClick={(event) => {
        // A click on a link or a button is its own action.
        if (!(event.target as HTMLElement).closest("a,button")) setOpen((value) => !value);
      }}
    >
      <DateBlock view={view} today={today} />
      <div className="min-w-0 flex-1 basis-[calc(100%-4rem)] sm:basis-0">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <UrlLink href={view.url} className="font-medium leading-snug hover:underline">
            {view.title}
          </UrlLink>
          {view.fresh && view.state === "none" ? <Tag tone="new">новое</Tag> : null}
          {view.state === "going" ? <Tag tone="ok">иду</Tag> : null}
          {view.deadlineIn !== null ? (
            <Tag tone={view.deadlineIn <= 7 || emphasis === "deadline" ? "warn" : "plain"} title={`${view.deadlineLabel ?? "дедлайн"}: ${view.deadline}`}>
              {view.deadlineLabel ?? "дедлайн"}: {shortDate(view.deadline!)} · {daysLeft(view.deadlineIn)}
            </Tag>
          ) : null}
          {conflict ? <Tag tone="warn">пересекается с поездкой: {conflict.city}</Tag> : null}
          {view.reg ? (
            <Tag
              tone={view.reg.status === "registered" || view.reg.status === "pending" ? "ok" : "plain"}
              title={view.reg.note ?? (view.reg.threadId ? "Открыть тред регистрации" : undefined)}
              onClick={view.reg.threadId ? () => actions.openThread(view.reg!.threadId!) : undefined}
            >
              {REG_LABEL[view.reg.status]}
            </Tag>
          ) : null}
        </div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          <span className="mr-1.5 inline-block align-baseline">
            <Dot category={view.category} />
          </span>
          {[CATEGORY_LABEL[view.category], ...meta].join(" · ")}
        </div>
        <div className="mt-1 text-xs">
          <span
            className={cn("mr-1.5 tracking-wider", view.score === undefined && "text-muted-foreground")}
            title={view.score === undefined ? "Оценка по умолчанию: агент это событие ещё не смотрел" : "Оценка агента"}
            aria-label={`оценка ${view.eff} из 3`}
          >
            {stars(view.eff)}
          </span>
          {view.why ?? (view.score === undefined ? <span className="text-muted-foreground">ещё не оценено</span> : null)}
        </div>
        {blurb && (blurbs.show || open) ? <p className={cn("mt-1 text-xs text-muted-foreground", !open && "line-clamp-2")}>{blurb}</p> : null}
        {open ? (
          <div className="mt-2 space-y-2">
            {view.description && view.about ? <p className="text-xs text-muted-foreground">Текст организатора: {view.description}</p> : null}
            <div className="text-xs text-muted-foreground">
              {[view.host ? `Организатор: ${view.host}` : "", view.venue ? `Место: ${view.venue}` : "", view.time && multiDay ? `Начало: ${view.time}` : "", view.end && !multiDay && localTime(view.end, zoneOf(view)) ? `до ${localTime(view.end, zoneOf(view))}` : ""]
                .filter(Boolean)
                .join(" · ")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {view.reg && view.reg.status !== "declined" ? null : (
                <Button size="sm" disabled={actions.busy === view.id} onClick={() => actions.register(view.id)}>
                  {actions.busy === view.id ? "Создаю тред…" : "Зарегистрируй меня"}
                </Button>
              )}
              <Button asChild size="sm" variant="outline">
                <UrlLink href={view.url}>
                  <Icon name="ExternalLink" />
                  Открыть
                </UrlLink>
              </Button>
              <Button asChild size="sm" variant="outline">
                <UrlLink href={calendarLink(view)}>
                  <Icon name="Calendar" />В календарь
                </UrlLink>
              </Button>
              {(view.alt ?? []).map((url) => (
                <Button key={url} asChild size="sm" variant="ghost">
                  <UrlLink href={url}>{new URL(url).host.replace(/^www\./, "")}</UrlLink>
                </Button>
              ))}
              {view.calendarId && !actions.followed.has(view.calendarId) ? (
                <Button size="sm" variant="ghost" onClick={() => actions.follow(view.id)}>
                  <Icon name="Plus" />
                  Следить за организатором
                </Button>
              ) : null}
            </div>
            {view.calendarId && actions.followed.has(view.calendarId) ? (
              <div className="text-xs text-muted-foreground">Вы следите за организатором «{view.calendarName ?? view.host}»: все его события попадают в ленту.</div>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="ml-14 flex shrink-0 gap-1 self-start sm:ml-0">
        <IconToggle icon="Star" label={view.state === "saved" ? "Убрать из сохранённых" : "Сохранить"} active={view.state === "saved"} onClick={() => toggle("saved")} />
        <IconToggle icon="Check" label={view.state === "going" ? "Не иду" : "Иду"} active={view.state === "going"} onClick={() => toggle("going")} />
        <IconToggle icon="X" label={view.state === "hidden" ? "Вернуть в ленту" : "Скрыть"} active={view.state === "hidden"} onClick={() => toggle("hidden")} />
      </div>
    </article>
  );
}

function IconToggle({ icon, label, active, onClick }: { icon: string; label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      className={cn("grid size-7 place-items-center rounded-md border border-border text-muted-foreground hover:bg-state-hover hover:text-foreground", active && "border-transparent bg-foreground text-background hover:bg-foreground/90 hover:text-background")}
    >
      <Icon name={icon} className="size-3.5" />
    </button>
  );
}

// --- feed -------------------------------------------------------------------

type Group = { key: string; title: string; order: string; items: EventView[] };

const MONTHS_FULL = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];

function groupByDate(views: readonly EventView[], today: string, trips: readonly Trip[]): Group[] {
  const sunday = addDays(today, 7 - weekday(today));
  const nextSunday = addDays(sunday, 7);
  const groups = new Map<string, Group>();
  const add = (key: string, title: string, order: string, view: EventView) => {
    const group = groups.get(key) ?? { key, title, order, items: [] };
    group.items.push(view);
    groups.set(key, group);
  };
  for (const view of views) {
    const trip = view.tripId ? trips.find((item) => item.id === view.tripId) : undefined;
    const day = sortDay(view, today);
    if (trip) add(`trip:${trip.id}`, `✈ Поездка: ${trip.city}, ${dateRange(trip.from, trip.to)}${trip.label ? ` · ${trip.label}` : ""}`, `${trip.from < today ? today : trip.from}~`, view);
    // Long events that started before today would bury this week's list.
    else if (view.from < today && view.to > today) add("running", "Уже идут", `${today}~`, view);
    else if (day <= sunday) add("week", `Эта неделя · ${dateRange(today, sunday)}`, today, view);
    else if (day <= nextSunday) add("next", `Следующая неделя · ${dateRange(addDays(sunday, 1), nextSunday)}`, addDays(sunday, 1), view);
    else {
      const month = day.slice(0, 7);
      add(`m:${month}`, `${MONTHS_FULL[Number(month.slice(5)) - 1]}${month.slice(0, 4) === today.slice(0, 4) ? "" : ` ${month.slice(0, 4)}`}`, `${month}-00`, view);
    }
  }
  groups.get("running")?.items.sort((a, b) => a.to.localeCompare(b.to) || b.eff - a.eff);
  return [...groups.values()].sort((a, b) => a.order.localeCompare(b.order));
}

const SCORE_TITLE = ["Скрытые оценкой", "★ Может быть", "★★ Хорошие", "★★★ Не пропустить"];

function groupByScore(views: readonly EventView[]): Group[] {
  const groups: Group[] = [3, 2, 1, 0].map((score) => ({ key: `s${score}`, title: SCORE_TITLE[score]!, order: String(3 - score), items: [] }));
  for (const view of views) groups[3 - Math.max(0, Math.min(3, view.eff))]!.items.push(view);
  return groups.filter((group) => group.items.length);
}

function GroupList({ groups, today, trips, actions, emphasis }: { groups: readonly Group[]; today: string; trips: readonly Trip[]; actions: Actions; emphasis?: "deadline" }) {
  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <section key={group.key}>
          <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {group.title} <span className="font-normal">· {group.items.length}</span>
          </h3>
          <div className="space-y-1.5">
            {group.items.map((view) => (
              <EventCard key={view.id} view={view} today={today} trips={trips} actions={actions} emphasis={emphasis} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function Feed({ snapshot, actions }: { snapshot: Snapshot; actions: Actions }) {
  const [filters, update] = useStoredFilters();
  const blurbs = useContext(BlurbContext);
  const { today, events, trips } = snapshot;
  const filter = toFilter(filters);
  const shown = useMemo(() => events.filter((view) => matches(view, filter, today)), [events, today, filters]);
  // A chip's count is what choosing it would show, with the other filters kept.
  const byCategory = useMemo(() => {
    const counts = new Map<Category, number>();
    for (const view of events) if (matches(view, { ...filter, category: undefined }, today)) counts.set(view.category, (counts.get(view.category) ?? 0) + 1);
    return counts;
  }, [events, today, filters]);
  const byZone = useMemo(() => {
    const counts = new Map<string, number>();
    for (const view of events) {
      if (!matches(view, { ...filter, zone: undefined }, today)) continue;
      counts.set(view.zone, (counts.get(view.zone) ?? 0) + 1);
      if (view.tripId) counts.set("trip", (counts.get("trip") ?? 0) + 1);
    }
    return counts;
  }, [events, today, filters]);
  const total = [...byCategory.values()].reduce((sum, count) => sum + count, 0);
  const groups = filters.sort === "date" ? groupByDate(shown, today, trips) : groupByScore([...shown].sort((a, b) => b.eff - a.eff || byDate(today)(a, b)));
  const filtered = filters.search || filters.zone || filters.category || filters.freeOnly;

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Icon name="Search" className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={filters.search} onChange={(event) => update({ search: event.target.value })} placeholder="Поиск по названию, городу, организатору…" aria-label="Поиск событий" className="pl-8" />
          </div>
          <Chip active={filters.sort === "score"} onClick={() => update({ sort: filters.sort === "score" ? "date" : "score" })} title="Группировать по оценке, а не по неделям">
            Сначала важные
          </Chip>
          <Chip active={filters.freeOnly} onClick={() => update({ freeOnly: !filters.freeOnly })}>
            Только бесплатные
          </Chip>
          <Chip active={filters.all} onClick={() => update({ all: !filters.all })} title="Показать и то, что лента отсеяла: слабые для своей дальности и скрытые">
            Показать всё
          </Chip>
          <Chip active={blurbs.show} onClick={() => blurbs.setShow(!blurbs.show)} title="Краткое описание под каждым событием">
            Описания
          </Chip>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-9 shrink-0 text-xs text-muted-foreground">Где</span>
          <Chip active={filters.zone === null} onClick={() => update({ zone: null })}>
            Все
          </Chip>
          {ZONE_CHIPS.filter((chip) => (byZone.get(chip.id) ?? 0) > 0 || filters.zone === chip.id).map((chip) => (
            <Chip key={chip.id} active={filters.zone === chip.id} onClick={() => update({ zone: filters.zone === chip.id ? null : chip.id })}>
              {chip.label} <span className="opacity-70">{byZone.get(chip.id) ?? 0}</span>
            </Chip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-9 shrink-0 text-xs text-muted-foreground">Что</span>
          <Chip active={filters.category === null} onClick={() => update({ category: null })}>
            Все <span className="opacity-70">{total}</span>
          </Chip>
          {CATEGORIES.filter((category) => (byCategory.get(category) ?? 0) > 0 || filters.category === category).map((category) => (
            <Chip key={category} active={filters.category === category} onClick={() => update({ category: filters.category === category ? null : category })}>
              <Dot category={category} />
              {CATEGORY_LABEL[category]} <span className="opacity-70">{byCategory.get(category) ?? 0}</span>
            </Chip>
          ))}
        </div>
      </div>
      {shown.length === 0 ? (
        <Empty>
          {events.length === 0 ? "Событий пока нет. Нажмите «Обновить» вверху, чтобы собрать их из источников." : "Под эти фильтры ничего не подходит."}
          {filtered ? (
            <Button variant="ghost" size="sm" className="ml-2" onClick={() => update({ search: "", zone: null, category: null, freeOnly: false })}>
              Сбросить фильтры
            </Button>
          ) : null}
        </Empty>
      ) : (
        <GroupList groups={groups} today={today} trips={trips} actions={actions} />
      )}
    </div>
  );
}

// --- saved, deadlines ---------------------------------------------------------

function Saved({ snapshot, actions }: { snapshot: Snapshot; actions: Actions }) {
  const { today, events, trips } = snapshot;
  const mine = events.filter((view) => view.state === "saved" || view.state === "going");
  if (mine.length === 0) return <Empty>Здесь будут события, которые вы отметили звёздочкой («сохранить») или галочкой («иду»).</Empty>;
  const groups: Group[] = [
    { key: "going", title: "Иду", order: "0", items: mine.filter((view) => view.state === "going") },
    { key: "saved", title: "Сохранённые", order: "1", items: mine.filter((view) => view.state === "saved") },
  ].filter((group) => group.items.length);
  return <GroupList groups={groups} today={today} trips={trips} actions={actions} />;
}

function Deadlines({ snapshot, actions }: { snapshot: Snapshot; actions: Actions }) {
  const { today, events, trips } = snapshot;
  // Deadlines matter wherever the event is, so the feed's distance rule does not apply.
  const dated = events
    .filter((view) => view.deadlineIn !== null && view.state !== "hidden" && (view.eff >= 2 || view.state !== "none") && view.reg?.status !== "registered")
    .sort((a, b) => a.deadline!.localeCompare(b.deadline!) || b.eff - a.eff);
  if (dated.length === 0) return <Empty>Ближайших дедлайнов нет. Сюда попадают сроки регистрации, заявок и подачи работ у событий с оценкой от ★★ и у сохранённых.</Empty>;
  const groups: Group[] = [
    { key: "week", title: "В ближайшие 7 дней", order: "0", items: dated.filter((view) => view.deadlineIn! <= 7) },
    { key: "month", title: "В ближайшие 30 дней", order: "1", items: dated.filter((view) => view.deadlineIn! > 7 && view.deadlineIn! <= 30) },
    { key: "later", title: "Позже", order: "2", items: dated.filter((view) => view.deadlineIn! > 30) },
  ].filter((group) => group.items.length);
  return <GroupList groups={groups} today={today} trips={trips} actions={actions} emphasis="deadline" />;
}

// --- trips ------------------------------------------------------------------

function Trips({ snapshot, report }: { snapshot: Snapshot; report: (cause: unknown) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const nav = useBbNavigate();
  const [form, setForm] = useState({ city: "", from: "", to: "", label: "" });
  const [pending, setPending] = useState(false);
  const ready = form.city.trim() && form.from && form.to && form.from <= form.to;
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        События в городе поездки в её даты идут в ленте отдельным блоком, а домашние события на те же дни получают пометку. Агент сам добавляет сюда поездки из заметок проекта daily.
      </p>
      {snapshot.trips.length === 0 ? (
        <Empty>Поездок нет.</Empty>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {snapshot.trips.map((trip) => {
            const count = snapshot.events.filter((view) => view.tripId === trip.id && view.fits).length;
            return (
              <li key={trip.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                <span className="font-medium">✈ {trip.city}</span>
                <span className="text-muted-foreground">{dateRange(trip.from, trip.to)}</span>
                {trip.label ? <span className="text-muted-foreground">· {trip.label}</span> : null}
                {trip.lat === undefined ? <Tag tone="warn">город не найден: источники его не ищут</Tag> : null}
                <span className="flex-1" />
                <Button variant="ghost" size="sm" onClick={() => nav.toPluginPanel(PAGE_PATH, { subPath: "" })}>
                  событий в ленте: {count}
                </Button>
                <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" aria-label={`Удалить поездку: ${trip.city}`} onClick={() => rpc.call("removeTrip", { id: trip.id }).catch(report)}>
                  <Icon name="Trash2" className="size-4" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready || pending) return;
          setPending(true);
          rpc
            .call("addTrip", { city: form.city.trim(), from: form.from, to: form.to, label: form.label.trim() || undefined })
            .then(() => setForm({ city: "", from: "", to: "", label: "" }), report)
            .finally(() => setPending(false));
        }}
      >
        <label className="min-w-32 flex-1 space-y-1 text-xs text-muted-foreground">
          Город
          <Input value={form.city} onChange={(event) => setForm({ ...form, city: event.target.value })} placeholder="Paris" />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          С
          <Input type="date" value={form.from} onChange={(event) => setForm({ ...form, from: event.target.value })} />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          По
          <Input type="date" value={form.to} onChange={(event) => setForm({ ...form, to: event.target.value })} />
        </label>
        <label className="min-w-32 flex-1 space-y-1 text-xs text-muted-foreground">
          Зачем
          <Input value={form.label} onChange={(event) => setForm({ ...form, label: event.target.value })} placeholder="NeurIPS" />
        </label>
        <Button type="submit" disabled={!ready || pending}>
          <Icon name="Plus" />
          Добавить
        </Button>
      </form>
    </div>
  );
}

// --- settings -----------------------------------------------------------------

function ProfileField({ label, hint, value, onSave }: { label: string; hint: string; value: string; onSave: (value: string) => Promise<unknown> }) {
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(value), [value]);
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium">{label}</span>
      <span className="block text-xs text-muted-foreground">{hint}</span>
      <textarea
        value={draft}
        maxLength={1500}
        rows={3}
        onChange={(event) => setDraft(event.target.value)}
        className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      {draft !== value ? (
        <Button
          size="sm"
          disabled={saving}
          onClick={() => {
            setSaving(true);
            void onSave(draft).finally(() => setSaving(false));
          }}
        >
          {saving ? "Сохраняю…" : "Сохранить"}
        </Button>
      ) : null}
    </label>
  );
}

function Calendars({ snapshot, report }: { snapshot: Snapshot; report: (cause: unknown) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [address, setAddress] = useState("");
  const [pending, setPending] = useState(false);
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">Календари организаторов</h3>
      <p className="text-sm text-muted-foreground">
        Все события календаря Luma, за которым вы следите, попадают в ленту: в Европе и онлайн. Добавить можно здесь по ссылке или кнопкой «Следить за организатором» в раскрытой карточке; агент тоже пополняет список.
      </p>
      {snapshot.calendars.length === 0 ? (
        <Empty>Пока ни одного календаря.</Empty>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {snapshot.calendars.map((calendar) => {
            const count = snapshot.events.filter((view) => view.calendarId === calendar.id).length;
            return (
              <li key={calendar.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                {calendar.slug ? (
                  <UrlLink href={`https://luma.com/${calendar.slug}`} className="font-medium hover:underline">
                    {calendar.name}
                  </UrlLink>
                ) : (
                  <span className="font-medium">{calendar.name}</span>
                )}
                <span className="text-xs text-muted-foreground">
                  событий: {count}
                  {calendar.by === "agent" ? " · добавил агент" : ""}
                </span>
                <span className="flex-1" />
                <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" aria-label={`Не следить: ${calendar.name}`} onClick={() => rpc.call("unfollowCalendar", { id: calendar.id }).catch(report)}>
                  <Icon name="Trash2" className="size-4" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!address.trim() || pending) return;
          setPending(true);
          rpc
            .call("followCalendar", { address: address.trim() })
            .then(() => setAddress(""), report)
            .finally(() => setPending(false));
        }}
      >
        <Input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="https://luma.com/… — календарь или любое его событие" aria-label="Адрес календаря Luma" className="min-w-56 flex-1" />
        <Button type="submit" disabled={!address.trim() || pending}>
          <Icon name="Plus" />
          {pending ? "Ищу…" : "Следить"}
        </Button>
      </form>
    </section>
  );
}

function Settings({ snapshot, report }: { snapshot: Snapshot; report: (cause: unknown) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const save = (patch: Partial<Snapshot["profile"]>) => rpc.call("setProfile", patch).catch(report);
  const sources = Object.entries(snapshot.lastFetch?.sources ?? {});
  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">Профиль интересов</h3>
        <p className="text-sm text-muted-foreground">По этим текстам агент ставит событиям оценку от ★ до ★★★. Дом: {snapshot.home.city}.</p>
        <ProfileField label="Профессиональное" hint="Темы, форматы, цели." value={snapshot.profile.professional} onSave={(professional) => save({ professional })} />
        <ProfileField label="Отдых" hint="Что нравится из развлечений." value={snapshot.profile.leisure} onSave={(leisure) => save({ leisure })} />
        <ProfileField label="Что агент понял по вашим оценкам" hint="Агент дополняет эту заметку по тому, что вы сохраняете и скрываете. Её можно править." value={snapshot.profile.notes} onSave={(notes) => save({ notes })} />
      </section>
      <Calendars snapshot={snapshot} report={report} />
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Источники</h3>
        {sources.length === 0 ? (
          <Empty>Сбора ещё не было.</Empty>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {sources.map(([id, run]) => (
                <tr key={id} className="border-b border-border last:border-0">
                  <td className="py-1.5 pr-3">{SOURCE_LABEL[id] ?? id}</td>
                  <td className="py-1.5 pr-3 text-muted-foreground">{run.ok ? `найдено ${run.found}, новых ${run.added}` : <span className="text-destructive">ошибка: {run.error}</span>}</td>
                  <td className="py-1.5 text-right tabular-nums text-muted-foreground">{(run.ms / 1000).toFixed(1)} с</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="text-xs text-muted-foreground">Остальное (концерты, фестивали, летние школы, городские афиши) агент ищет в вебе и добавляет командой bb events add.</p>
      </section>
    </div>
  );
}

// --- page -------------------------------------------------------------------

function fetchedText(snapshot: Snapshot): string {
  if (snapshot.fetching) return "собираю события…";
  const last = snapshot.lastFetch;
  if (!last) return "сбора ещё не было";
  const at = new Date(last.at);
  const day = at.toLocaleDateString("sv-SE") === new Date().toLocaleDateString("sv-SE") ? "сегодня" : shortDate(at.toLocaleDateString("sv-SE"));
  const fresh = snapshot.events.filter((view) => view.fresh && view.fits && view.state === "none").length;
  const failed = Object.values(last.sources).filter((run) => !run.ok).length;
  return [`обновлено ${day} ${at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`, fresh ? `новых: ${fresh}` : "", snapshot.untriaged ? `ждут оценки: ${snapshot.untriaged}` : "", failed ? `источников с ошибкой: ${failed}` : ""].filter(Boolean).join(" · ");
}

function EventsPage({ subPath }: PluginNavPanelProps) {
  const nav = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot, error, setError } = useSnapshot();
  const [busy, setBusy] = useState<string | null>(null);
  const blurbs = useStoredBlurbs();
  const tab = subPath.split("/")[0] ?? "";
  const report = useCallback((cause: unknown) => setError(errorText(cause)), [setError]);
  const actions: Actions = useMemo(
    () => ({
      busy,
      setState: (id, state) => void rpc.call("setState", { id, state }).catch(report),
      openThread: (threadId) => nav.toThread(threadId),
      register: (id) => {
        setBusy(id);
        rpc
          .call("register", { id })
          .catch(report)
          .finally(() => setBusy(null));
      },
      follow: (eventId) => void rpc.call("followCalendar", { eventId }).catch(report),
      followed: new Set((snapshot?.calendars ?? []).map((calendar) => calendar.id)),
    }),
    [rpc, nav, busy, report, snapshot?.calendars],
  );
  const counts = useMemo(() => {
    const events = snapshot?.events ?? [];
    return {
      "": events.filter((view) => view.fits && view.state !== "hidden").length,
      saved: events.filter((view) => view.state === "saved" || view.state === "going").length,
      deadlines: events.filter((view) => view.deadlineIn !== null && view.state !== "hidden" && (view.eff >= 2 || view.state !== "none") && view.reg?.status !== "registered").length,
      trips: snapshot?.trips.length ?? 0,
      settings: null,
    } as Record<string, number | null>;
  }, [snapshot]);

  return (
    <BlurbContext.Provider value={blurbs}>
    <div className="ev-root flex h-full min-h-0 flex-col">
      <style>{PALETTE_CSS}</style>
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-3 pt-2">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => nav.toPluginPanel(PAGE_PATH, { subPath: item.id })}
            className={cn("-mb-px shrink-0 whitespace-nowrap border-b-2 border-transparent px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground", tab === item.id && "border-foreground text-foreground")}
          >
            {item.title}
            {counts[item.id] ? <span className="ml-1.5 text-xs text-muted-foreground">{counts[item.id]}</span> : null}
          </button>
        ))}
        <span className="flex-1" />
        {snapshot ? <span className="mb-1 hidden shrink-0 text-xs text-muted-foreground md:inline">{fetchedText(snapshot)}</span> : null}
        <Button
          variant="ghost"
          size="sm"
          className="mb-1 shrink-0 text-muted-foreground"
          disabled={snapshot?.fetching ?? true}
          onClick={() => void rpc.call("refresh", {}).catch(report)}
          aria-label="Собрать события из источников сейчас"
        >
          <Icon name="ArrowReloadHorizontal" className={cn("size-4", snapshot?.fetching && "animate-spin")} />
          Обновить
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-4 py-4">
          {snapshot ? <p className="mb-3 text-xs text-muted-foreground md:hidden">{fetchedText(snapshot)}</p> : null}
          {error ? (
            <p role="alert" className="mb-3 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {!snapshot ? (
            error ? null : (
              <Empty>Загрузка…</Empty>
            )
          ) : tab === "saved" ? (
            <Saved snapshot={snapshot} actions={actions} />
          ) : tab === "deadlines" ? (
            <Deadlines snapshot={snapshot} actions={actions} />
          ) : tab === "trips" ? (
            <Trips snapshot={snapshot} report={report} />
          ) : tab === "settings" ? (
            <Settings snapshot={snapshot} report={report} />
          ) : (
            <Feed snapshot={snapshot} actions={actions} />
          )}
        </div>
      </div>
    </div>
    </BlurbContext.Provider>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: PANEL_ID,
    title: "Events",
    icon: "Calendar",
    path: PAGE_PATH,
    component: EventsPage,
  });
});
