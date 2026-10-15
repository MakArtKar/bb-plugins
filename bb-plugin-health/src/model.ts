// Health data model: metrics, dashboards, goals and entries, and the pure
// logic over them (day aggregation, clock times across midnight, goals).
//
// Dates are local calendar days as "YYYY-MM-DD" in the server's time zone.
// A "time" metric (bedtime) stores minutes after 12:00 of the day before its
// date, so 23:30 → 690 and 00:40 → 760: one night is one continuous range,
// and averages and goals work across midnight. Its date is the morning the
// night ends, the same day the sleep duration of that night is logged for.
import { z } from "zod";

export class HealthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

// --- schemas ----------------------------------------------------------------

export const ID = /^[a-z][a-z0-9-]{0,31}$/;
export const idSchema = z.string().regex(ID, "ids are lowercase latin letters, digits and '-', starting with a letter (max 32)");
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const dateSchema = z
  .string()
  .regex(DATE, "dates are YYYY-MM-DD")
  .refine((value) => localDate(parseDate(value)) === value, "no such date");

export const AGGS = ["last", "sum", "avg", "min", "max"] as const;
export const KINDS = ["number", "time"] as const;
export const CHARTS = ["line", "bar"] as const;
export const OPS = ["gte", "lte"] as const;
export const PERIODS = ["day", "week-avg", "week-sum", "by-date"] as const;

export const metricSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(40),
  unit: z.string().trim().max(12),
  kind: z.enum(KINDS),
  /** How a day's entries combine into the day's value. */
  agg: z.enum(AGGS),
  chart: z.enum(CHARTS),
  decimals: z.number().int().min(0).max(3),
});
export type Metric = z.infer<typeof metricSchema>;

export const chartSchema = z.object({
  title: z.string().max(60).optional(),
  type: z.enum(["line", "bar", "stacked"]),
  metrics: z.array(idSchema).min(1).max(6),
});
export type Chart = z.infer<typeof chartSchema>;

export const dashboardSchema = z.object({
  id: idSchema,
  title: z.string().trim().min(1).max(40),
  icon: z.string().max(8).optional(),
  /** The first metric is the dashboard's headline on the Overview. */
  metrics: z.array(idSchema).min(1).max(8),
  /** Charts to draw. Default: one chart per metric. */
  charts: z.array(chartSchema).max(6).optional(),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

export const goalSchema = z.object({
  id: z.string().regex(/^g-[a-z0-9]{4,8}$/),
  metric: idSchema,
  op: z.enum(OPS),
  target: z.number().finite(),
  /**
   * day: each day's value meets the target (shown over the last 7 days).
   * week-avg: the average of the last 7 days with data meets it.
   * week-sum: the sum over the current week (Mon–Sun) meets it.
   * by-date: the latest value reaches the target by `deadline`.
   */
  period: z.enum(PERIODS),
  deadline: dateSchema.optional(),
  /** by-date: the value progress counts from. Default: the value when set. */
  baseline: z.number().finite().optional(),
  createdAt: z.string(),
});
export type Goal = z.infer<typeof goalSchema>;

export const entrySchema = z.object({
  id: z.string().regex(/^e-[a-z0-9]{6,10}$/),
  metric: idSchema,
  date: dateSchema,
  value: z.number().finite(),
  note: z.string().max(200).optional(),
  at: z.string(),
  threadId: z.string().optional(),
});
export type Entry = z.infer<typeof entrySchema>;

/**
 * Parse an entry and drop keys left undefined, such as `threadId` when a
 * script logs outside a thread. RPC results must be plain JSON values.
 */
export function makeEntry(input: unknown): Entry {
  const entry = entrySchema.parse(input);
  for (const key of Object.keys(entry) as (keyof Entry)[]) if (entry[key] === undefined) delete entry[key];
  return entry;
}

export const configSchema = z.object({
  version: z.literal(1),
  metrics: z.array(metricSchema),
  dashboards: z.array(dashboardSchema),
  goals: z.array(goalSchema),
  diaryThreadId: z.string().nullable(),
});
export type Config = z.infer<typeof configSchema>;

// --- defaults ---------------------------------------------------------------

const metric = (id: string, name: string, unit: string, rest: Partial<Metric> = {}): Metric => ({
  id,
  name,
  unit,
  kind: "number",
  agg: "last",
  chart: "line",
  decimals: 1,
  ...rest,
});

export function defaultConfig(now: Date): Config {
  const createdAt = now.toISOString();
  return {
    version: 1,
    metrics: [
      metric("sleep", "Сон", "ч"),
      metric("bedtime", "Отход ко сну", "", { kind: "time", decimals: 0 }),
      metric("weight", "Вес", "кг"),
      metric("kcal", "Калории", "ккал", { agg: "sum", chart: "bar", decimals: 0 }),
      metric("protein", "Белки", "г", { agg: "sum", chart: "bar", decimals: 0 }),
      metric("fat", "Жиры", "г", { agg: "sum", chart: "bar", decimals: 0 }),
      metric("carbs", "Углеводы", "г", { agg: "sum", chart: "bar", decimals: 0 }),
    ],
    dashboards: [
      { id: "sleep", title: "Сон", icon: "😴", metrics: ["sleep"] },
      { id: "bedtime", title: "Отход ко сну", icon: "🌙", metrics: ["bedtime"] },
      { id: "weight", title: "Вес", icon: "⚖️", metrics: ["weight"] },
      {
        id: "nutrition",
        title: "Питание",
        icon: "🍽️",
        metrics: ["kcal", "protein", "fat", "carbs"],
        charts: [
          { type: "bar", metrics: ["kcal"] },
          { title: "БЖУ, г", type: "stacked", metrics: ["protein", "fat", "carbs"] },
        ],
      },
    ],
    goals: [
      { id: "g-sleep1", metric: "sleep", op: "gte", target: 7.5, period: "week-avg", createdAt },
      { id: "g-bed1", metric: "bedtime", op: "lte", target: clockToValue(23 * 60 + 30), period: "day", createdAt },
    ],
    diaryThreadId: null,
  };
}

// --- dates ------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");
export const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export function parseDate(value: string): Date {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y!, m! - 1, d!, 12);
}
export function addDays(date: string, days: number): string {
  const d = parseDate(date);
  d.setDate(d.getDate() + days);
  return localDate(d);
}
export function daysBetween(from: string, to: string): number {
  return Math.round((parseDate(to).getTime() - parseDate(from).getTime()) / 86_400_000);
}
/** Monday of the week that holds `date`. */
export function weekStart(date: string): string {
  const day = (parseDate(date).getDay() + 6) % 7;
  return addDays(date, -day);
}

/** "today", "yesterday", "-3", or YYYY-MM-DD → YYYY-MM-DD. */
export function resolveDate(input: string, now: Date): string {
  const value = input.trim().toLowerCase();
  const today = localDate(now);
  if (value === "today" || value === "сегодня") return today;
  if (value === "yesterday" || value === "вчера") return addDays(today, -1);
  if (/^-\d{1,3}$/.test(value)) return addDays(today, Number(value));
  const parsed = dateSchema.safeParse(value);
  if (!parsed.success) throw new HealthError(`bad date "${input}"`, "bad_date", "Use YYYY-MM-DD, today, yesterday or -N (days ago).");
  return parsed.data;
}

// --- clock times (bedtime) ---------------------------------------------------

/** Minutes after midnight → stored value (minutes after the previous noon). */
export const clockToValue = (minutesOfDay: number) => (minutesOfDay + 720) % 1440;
/** Stored value → minutes after midnight. */
export const valueToClock = (value: number) => (((Math.round(value) + 720) % 1440) + 1440) % 1440;
export const formatClock = (value: number) => {
  const m = valueToClock(value);
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
};

export function parseClock(input: string): number | null {
  const match = /^(\d{1,2})[:.h](\d{2})$/.exec(input.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  return h < 24 && m < 60 ? h * 60 + m : null;
}

/**
 * The date a clock time logged at `now` belongs to: the most recent past
 * moment with that clock time, shifted 12 h forward, so an evening or a
 * night after midnight both land on the morning the night ends.
 */
export function dateForClock(minutesOfDay: number, now: Date): string {
  const at = new Date(now);
  at.setHours(Math.floor(minutesOfDay / 60), minutesOfDay % 60, 0, 0);
  if (at.getTime() > now.getTime()) at.setDate(at.getDate() - 1);
  at.setHours(at.getHours() + 12);
  return localDate(at);
}

// --- values -----------------------------------------------------------------

/** Parses a value as the agent typed it: "78,6", "7.5", "7h30", "00:40". */
export function parseValue(m: Metric, input: string): number {
  const raw = input.trim();
  if (m.kind === "time") {
    const minutes = parseClock(raw);
    if (minutes === null) throw new HealthError(`${m.id} takes a clock time like 23:30, got "${input}"`, "bad_value");
    return clockToValue(minutes);
  }
  const hm = /^(\d{1,2})\s*[hч:]\s*(\d{1,2})?\s*(m|м|мин)?$/i.exec(raw);
  if (hm && m.unit === "ч") return round(Number(hm[1]) + Number(hm[2] ?? 0) / 60, 2);
  const n = Number(raw.replace(",", "."));
  if (!Number.isFinite(n) || raw === "") throw new HealthError(`${m.id} takes a number, got "${input}"`, "bad_value");
  return n;
}

const round = (n: number, decimals: number) => Math.round(n * 10 ** decimals) / 10 ** decimals;

export function formatValue(m: Metric, value: number | null | undefined, withUnit = true): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (m.kind === "time") return formatClock(value);
  const text = round(value, m.decimals).toLocaleString("ru-RU", { maximumFractionDigits: m.decimals, minimumFractionDigits: 0 });
  return withUnit && m.unit ? `${text} ${m.unit}` : text;
}

// --- aggregation --------------------------------------------------------------

export type DayValue = { date: string; value: number };

/** One value per day with entries, by the metric's aggregation, sorted. */
export function daily(m: Metric, entries: readonly Entry[]): DayValue[] {
  const byDate = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (entry.metric !== m.id) continue;
    const list = byDate.get(entry.date) ?? [];
    list.push(entry);
    byDate.set(entry.date, list);
  }
  return [...byDate]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => {
      const values = list.sort((a, b) => a.at.localeCompare(b.at)).map((entry) => entry.value);
      let value: number;
      switch (m.agg) {
        case "sum":
          value = values.reduce((a, b) => a + b, 0);
          break;
        case "avg":
          value = values.reduce((a, b) => a + b, 0) / values.length;
          break;
        case "min":
          value = Math.min(...values);
          break;
        case "max":
          value = Math.max(...values);
          break;
        default:
          value = values[values.length - 1]!;
      }
      return { date, value };
    });
}

// --- goals ------------------------------------------------------------------

export type GoalStatus = "met" | "on-track" | "behind" | "no-data";
export type GoalProgress = {
  /** 0..1 for the progress bar. */
  progress: number;
  status: GoalStatus;
  /** Short Russian line for the UI and the CLI, e.g. "5 из 7 дней". */
  detail: string;
  /** The value the goal compares now, if any. */
  current: number | null;
};

const meets = (op: Goal["op"], value: number, target: number) => (op === "gte" ? value >= target : value <= target);
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const daysWord = (n: number) => {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "день";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return "дня";
  return "дней";
};

const MONTHS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
export const shortDate = (date: string) => {
  const d = parseDate(date);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
};

export function describeGoal(goal: Goal, m: Metric): string {
  const sign = goal.op === "gte" ? (m.kind === "time" ? "не раньше" : "≥") : m.kind === "time" ? "не позже" : "≤";
  const value = formatValue(m, goal.target);
  switch (goal.period) {
    case "day":
      return `${sign} ${value} каждый день`;
    case "week-avg":
      return `${sign} ${value} в среднем за 7 дней`;
    case "week-sum":
      return `${sign} ${value} за неделю`;
    case "by-date":
      return goal.deadline ? `${value} к ${shortDate(goal.deadline)}` : `${sign} ${value}`;
  }
}

/** The value a by-date goal counts progress from. */
export function goalBaseline(goal: Goal, days: readonly DayValue[]): number | null {
  if (goal.baseline !== undefined) return goal.baseline;
  const since = goal.createdAt.slice(0, 10);
  const before = days.filter((day) => day.date <= since);
  return before.at(-1)?.value ?? days[0]?.value ?? null;
}

export function evaluateGoal(goal: Goal, m: Metric, days: readonly DayValue[], today: string): GoalProgress {
  const window = (from: string) => days.filter((day) => day.date >= from && day.date <= today);
  switch (goal.period) {
    case "day": {
      const week = window(addDays(today, -6));
      if (week.length === 0) return { progress: 0, status: "no-data", detail: "нет данных за 7 дней", current: null };
      const ok = week.filter((day) => meets(goal.op, day.value, goal.target)).length;
      const last = week.at(-1)!;
      return {
        progress: ok / 7,
        // Met only for a full good week; otherwise the latest day decides.
        status: ok === 7 ? "met" : meets(goal.op, last.value, goal.target) ? "on-track" : "behind",
        detail: `${ok} из 7 ${daysWord(7)} в норме`,
        current: last.value,
      };
    }
    case "week-avg": {
      const week = window(addDays(today, -6));
      if (week.length === 0) return { progress: 0, status: "no-data", detail: "нет данных за 7 дней", current: null };
      const avg = week.reduce((a, b) => a + b.value, 0) / week.length;
      const ok = meets(goal.op, avg, goal.target);
      const progress = goal.op === "gte" ? avg / goal.target : goal.target / avg;
      return {
        progress: m.kind === "time" ? (ok ? 1 : 0.5) : clamp01(progress),
        status: ok ? "met" : "behind",
        detail: `в среднем ${formatValue(m, avg)} (${week.length} ${daysWord(week.length)})`,
        current: avg,
      };
    }
    case "week-sum": {
      const week = window(weekStart(today));
      const sum = week.reduce((a, b) => a + b.value, 0);
      const ok = meets(goal.op, sum, goal.target);
      return {
        progress: clamp01(goal.target === 0 ? (ok ? 1 : 0) : sum / goal.target),
        status: week.length === 0 ? "no-data" : ok ? "met" : goal.op === "lte" ? "behind" : "on-track",
        detail: `${formatValue(m, sum)} из ${formatValue(m, goal.target)} на этой неделе`,
        current: sum,
      };
    }
    case "by-date": {
      const latest = window("0000-00-00").at(-1);
      if (!latest) return { progress: 0, status: "no-data", detail: "нет данных", current: null };
      const base = goalBaseline(goal, days) ?? latest.value;
      if (meets(goal.op, latest.value, goal.target)) {
        return { progress: 1, status: "met", detail: `достигнута: ${formatValue(m, latest.value)}`, current: latest.value };
      }
      const span = goal.target - base;
      const done = latest.value - base;
      const progress = span === 0 ? 0 : clamp01(done / span);
      const left = Math.abs(goal.target - latest.value);
      let detail = `осталось ${formatValue(m, left)}`;
      let status: GoalStatus = "on-track";
      if (goal.deadline) {
        const remaining = daysBetween(today, goal.deadline);
        if (remaining < 0) {
          status = "behind";
          detail += ` · срок прошёл`;
        } else {
          const perWeek = (left / Math.max(remaining, 1)) * 7;
          detail += ` · ${remaining} ${daysWord(remaining)} · нужно ${formatValue(m, perWeek)}/нед`;
          // After a week, behind if the pace since the goal was set would
          // not reach it in time; earlier there is too little to judge.
          const elapsed = daysBetween(goal.createdAt.slice(0, 10), today);
          const pace = (Math.max(0, done * Math.sign(span)) / Math.max(1, elapsed)) * 7;
          if (elapsed >= 7 && pace < perWeek) status = "behind";
        }
      }
      return { progress, status, detail, current: latest.value };
    }
  }
}

// --- config edits ------------------------------------------------------------

export function findMetric(config: Config, id: string): Metric {
  const found = config.metrics.find((m) => m.id === id);
  if (!found) {
    throw new HealthError(`no metric "${id}"`, "metric_not_found", `Metrics: ${config.metrics.map((m) => m.id).join(", ")}. Add one with \`bb health metric add\`.`);
  }
  return found;
}

export function findDashboard(config: Config, id: string): Dashboard {
  const found = config.dashboards.find((d) => d.id === id);
  if (!found) {
    throw new HealthError(`no dashboard "${id}"`, "dashboard_not_found", `Dashboards: ${config.dashboards.map((d) => d.id).join(", ")}.`);
  }
  return found;
}

/** Throws if a dashboard names a metric that does not exist. */
export function checkDashboard(config: Config, dashboard: Dashboard): Dashboard {
  const parsed = dashboardSchema.parse(dashboard);
  for (const id of [...parsed.metrics, ...(parsed.charts ?? []).flatMap((c) => c.metrics)]) findMetric(config, id);
  return parsed;
}

/** Charts to draw for a dashboard: its own, else one per metric. */
export function chartsOf(config: Config, dashboard: Dashboard): Chart[] {
  if (dashboard.charts?.length) return dashboard.charts;
  return dashboard.metrics.map((id) => ({ type: findMetric(config, id).chart, metrics: [id] }));
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
export function randomId(prefix: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return `${prefix}-${out}`;
}

/** Parses a goal expression like ">=7.5", "<= 23:30", "76" (with an op). */
export function parseGoalTarget(m: Metric, input: string): { op?: Goal["op"]; target: number } {
  const match = /^\s*(>=|=>|≥|<=|=<|≤|>|<)?\s*(.+)$/.exec(input);
  const sign = match?.[1];
  const op = sign ? (/[>≥]/.test(sign) ? "gte" : "lte") : undefined;
  return { op, target: parseValue(m, match?.[2] ?? input) };
}
