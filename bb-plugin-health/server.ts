// bb-plugin-health — track health metrics (sleep, bedtime, weight, nutrition,
// and any the user adds) over time, with goals.
//
// - Config (metrics, dashboards, goals, the diary thread) lives under one kv
//   key; entries live in monthly kv buckets ("entries:YYYY-MM").
// - Agents write data with `bb health` (see skills/health/SKILL.md). The diary
//   thread gets live instructions with today's date and the current metrics.
// - The UI is a Health page in the sidebar: an Overview, a tab per dashboard,
//   and the diary thread beside them. server.ts publishes "health-changed"
//   after every write so the page follows the agent live.
import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  AGGS,
  chartSchema,
  chartsOf,
  CHARTS,
  checkDashboard,
  configSchema,
  daily,
  dateForClock,
  dateSchema,
  defaultConfig,
  describeGoal,
  entrySchema,
  evaluateGoal,
  findDashboard,
  findMetric,
  formatValue,
  HealthError,
  idSchema,
  KINDS,
  localDate,
  metricSchema,
  OPS,
  parseClock,
  parseGoalTarget,
  parseValue,
  PERIODS,
  randomId,
  resolveDate,
  addDays,
  type Config,
  type Dashboard,
  type Entry,
  type Goal,
  type GoalProgress,
  type Metric,
} from "./src/model";

export type { Chart, Config, Dashboard, DayValue, Entry, Goal, GoalProgress, Metric } from "./src/model";

const goalViewSchema = z.object({
  goal: z.custom<Goal>(),
  text: z.string(),
  progress: z.custom<GoalProgress>(),
});
export type GoalView = z.infer<typeof goalViewSchema>;

const snapshotSchema = z.object({
  today: z.string(),
  metrics: z.array(metricSchema),
  dashboards: z.array(z.object({ id: z.string(), title: z.string(), icon: z.string().optional(), metrics: z.array(z.string()), charts: z.array(chartSchema) })),
  goals: z.array(goalViewSchema),
  /** Daily values per metric, oldest first. */
  series: z.record(z.string(), z.array(z.object({ date: z.string(), value: z.number() }))),
  /** The newest entries per dashboard. */
  recent: z.record(z.string(), z.array(entrySchema)),
  diary: z.object({ threadId: z.string(), title: z.string() }).nullable(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const rpcContract = defineRpcContract({
  snapshot: { input: z.object({}).strict(), output: snapshotSchema },
  createDiary: { input: z.object({}).strict(), output: z.object({ threadId: z.string() }) },
  deleteEntry: { input: z.object({ entryId: z.string() }).strict(), output: z.object({ ok: z.literal(true) }) },
});

export const CHANGED = "health-changed";
const CONFIG_KEY = "config";
const ENTRIES_PREFIX = "entries:";
const RECENT_LIMIT = 30;
const DIARY_TITLE = "Дневник здоровья";

const bucketOf = (date: string) => ENTRIES_PREFIX + date.slice(0, 7);

export default async function plugin(bb: BbPluginApi) {
  // --- storage -------------------------------------------------------------
  let config: Config;
  {
    const parsed = configSchema.safeParse(await bb.storage.kv.get<unknown>(CONFIG_KEY));
    if (parsed.success) config = parsed.data;
    else {
      if (parsed.error && (await bb.storage.kv.get<unknown>(CONFIG_KEY)) !== undefined) {
        bb.log.warn(`unreadable config, starting from defaults: ${parsed.error.issues[0]?.message}`);
      }
      config = defaultConfig(new Date());
      await bb.storage.kv.set(CONFIG_KEY, config);
    }
  }

  /** Entries by month bucket. */
  const buckets = new Map<string, Entry[]>();
  for (const key of await bb.storage.kv.list(ENTRIES_PREFIX)) {
    const raw = await bb.storage.kv.get<unknown>(key);
    const list = z.array(z.unknown()).safeParse(raw);
    if (!list.success) {
      bb.log.warn(`skipping unreadable ${key}`);
      continue;
    }
    const entries: Entry[] = [];
    for (const item of list.data) {
      const parsed = entrySchema.safeParse(item);
      if (parsed.success) entries.push(parsed.data);
    }
    buckets.set(key, entries);
  }
  const allEntries = () => [...buckets.values()].flat();

  // Writes run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }
  const publish = () => bb.realtime.publish(CHANGED, {});

  async function saveConfig(next: Config) {
    config = configSchema.parse(next);
    await bb.storage.kv.set(CONFIG_KEY, config);
    publish();
  }

  async function saveBuckets(keys: Iterable<string>) {
    for (const key of new Set(keys)) {
      const list = buckets.get(key) ?? [];
      if (list.length) await bb.storage.kv.set(key, list);
      else {
        buckets.delete(key);
        await bb.storage.kv.delete(key);
      }
    }
    publish();
  }

  function freshEntryId(pending: readonly Entry[] = []): string {
    const ids = new Set([...allEntries(), ...pending].map((entry) => entry.id));
    for (;;) {
      const id = randomId("e", 8);
      if (!ids.has(id)) return id;
    }
  }

  function findEntry(entryId: string): { key: string; index: number; entry: Entry } {
    for (const [key, list] of buckets) {
      const index = list.findIndex((entry) => entry.id === entryId);
      if (index >= 0) return { key, index, entry: list[index]! };
    }
    throw new HealthError(`no entry ${entryId}`, "entry_not_found", "Run `bb health entries` for ids.");
  }

  async function removeEntries(entryIds: readonly string[]): Promise<Entry[]> {
    const removed: Entry[] = [];
    const touched: string[] = [];
    for (const id of entryIds) {
      const { key, index, entry } = findEntry(id);
      buckets.get(key)!.splice(index, 1);
      removed.push(entry);
      touched.push(key);
    }
    await saveBuckets(touched);
    return removed;
  }

  // --- views ---------------------------------------------------------------
  const today = () => localDate(new Date());
  const dailyOf = (m: Metric, entries = allEntries()) => daily(m, entries);

  function goalView(goal: Goal, entries = allEntries()): GoalView {
    const m = findMetric(config, goal.metric);
    return { goal, text: describeGoal(goal, m), progress: evaluateGoal(goal, m, dailyOf(m, entries), today()) };
  }

  async function diaryInfo(): Promise<{ threadId: string; title: string } | null> {
    if (!config.diaryThreadId) return null;
    try {
      const thread = await bb.sdk.threads.get({ threadId: config.diaryThreadId });
      return { threadId: thread.id, title: thread.title ?? thread.titleFallback ?? DIARY_TITLE };
    } catch {
      return null;
    }
  }

  async function snapshot(): Promise<Snapshot> {
    const entries = allEntries();
    const series: Snapshot["series"] = {};
    for (const m of config.metrics) series[m.id] = dailyOf(m, entries);
    const recent: Snapshot["recent"] = {};
    const newest = [...entries].sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at));
    for (const dashboard of config.dashboards) {
      const ids = new Set(dashboard.metrics);
      recent[dashboard.id] = newest.filter((entry) => ids.has(entry.metric)).slice(0, RECENT_LIMIT);
    }
    return {
      today: today(),
      metrics: config.metrics,
      dashboards: config.dashboards.map((dashboard) => ({ ...dashboard, charts: chartsOf(config, dashboard) })),
      goals: config.goals.map((goal) => goalView(goal, entries)),
      series,
      recent,
      diary: await diaryInfo(),
    };
  }

  // --- text for the CLI and the agent ---------------------------------------
  const STATUS_MARK: Record<GoalProgress["status"], string> = { met: "✓", "on-track": "◔", behind: "✗", "no-data": "·" };

  function goalLine(view: GoalView): string {
    const m = findMetric(config, view.goal.metric);
    return `${STATUS_MARK[view.progress.status]} ${view.goal.id} ${m.name}: ${view.text} — ${view.progress.detail}`;
  }

  function dayValue(m: Metric, date: string, entries = allEntries()): number | null {
    return dailyOf(m, entries).find((day) => day.date === date)?.value ?? null;
  }

  function entryLine(entry: Entry): string {
    const m = config.metrics.find((item) => item.id === entry.metric);
    const value = m ? formatValue(m, entry.value) : String(entry.value);
    return `${entry.id}  ${entry.date}  ${m?.name ?? entry.metric}: ${value}${entry.note ? `  (${entry.note})` : ""}`;
  }

  function metricLine(m: Metric): string {
    const kind = m.kind === "time" ? "clock time HH:MM" : `number${m.unit ? `, ${m.unit}` : ""}`;
    return `${m.id} — ${m.name} (${kind}; day = ${m.agg} of entries)`;
  }

  function statusText(dashboardId?: string): string {
    const entries = allEntries();
    const date = today();
    const dashboards = dashboardId ? [findDashboard(config, dashboardId)] : config.dashboards;
    const lines = [`Today is ${date}.`];
    for (const dashboard of dashboards) {
      lines.push(`\n${dashboard.icon ?? ""} ${dashboard.title} [${dashboard.id}]`.trim());
      for (const id of dashboard.metrics) {
        const m = findMetric(config, id);
        const days = dailyOf(m, entries);
        const last = days.at(-1);
        const todays = days.find((day) => day.date === date);
        const shown = todays ?? last;
        lines.push(
          `  ${m.name}: ${formatValue(m, shown?.value)}${shown && shown.date !== date ? ` (last on ${shown.date})` : shown ? " (today)" : ""}`,
        );
        for (const goal of config.goals.filter((item) => item.metric === id)) lines.push(`    ${goalLine(goalView(goal, entries))}`);
      }
    }
    return lines.join("\n");
  }

  function diaryInstructions(): string {
    const now = new Date();
    return [
      `This thread is the user's health diary (bb Health plugin). The user writes what they ate, slept, weighed, etc., usually in Russian.`,
      `Now: ${localDate(now)} ${now.toTimeString().slice(0, 5)} (server local time).`,
      `Record every value with \`bb health log <metric>=<value> ...\` (several pairs at once, --date for past days, --note for context). Do not ask for confirmation of obvious entries; after logging reply in 1–3 short lines: what was recorded and the goal status the command printed.`,
      `Metrics: ${config.metrics.map((m) => `${m.id} (${m.name}${m.unit ? `, ${m.unit}` : ""}${m.kind === "time" ? ", HH:MM" : ""}${m.agg === "sum" ? ", summed per day" : ""})`).join("; ")}.`,
      `Sleep and bedtime belong to the morning the night ends: "лёг в 00:40, спал 7ч" logged in the morning → both for today (bedtime dates itself automatically; pass --date only for other nights).`,
      `Food: estimate kcal and protein/fat/carbs grams yourself when the user names a meal without numbers, say it is an estimate, and log kcal, protein, fat, carbs together.`,
      `Fix mistakes with \`bb health entries\` + \`bb health edit|delete\`. New things to track → \`bb health metric add\` and \`bb health dashboard add\`; goals → \`bb health goal set\`. See the health skill for details.`,
    ].join("\n");
  }

  // --- diary thread ----------------------------------------------------------
  async function createDiary(): Promise<string> {
    const existing = await diaryInfo();
    if (existing) return existing.threadId;
    // The diary needs no repository: it lives in bb's personal project
    // ("no project") with a personal workspace.
    const projects = (await bb.sdk.projects.list({ includePersonal: true })) as Array<{ id: string; kind?: string }>;
    const project = projects.find((p) => p.kind === "personal");
    if (!project) {
      throw new HealthError("bb has no personal project for the diary thread", "no_project", "Start a thread anywhere and run `bb health diary --set <thr_...>`.");
    }
    const thread = await bb.sdk.threads.spawn({
      projectId: project.id,
      environment: { type: "host", workspace: { type: "personal" } },
      title: DIARY_TITLE,
      prompt:
        "Это дневник здоровья. Поприветствуй меня одной короткой фразой и объясни в 2–3 строках, что сюда можно писать (сон, время отхода ко сну, вес, еда) и что можно попросить новый дашборд или цель. Ничего не записывай.",
    });
    await saveConfig({ ...config, diaryThreadId: thread.id });
    return thread.id;
  }

  bb.agents.contributeInstructions(({ threadId }) => (threadId && threadId === config.diaryThreadId ? diaryInstructions() : null));

  bb.events.on("thread.deleted", async ({ thread }) => {
    if (thread.id === config.diaryThreadId) await serialized(() => saveConfig({ ...config, diaryThreadId: null }));
  });

  // --- RPC -----------------------------------------------------------------
  const asRpcError = (error: unknown) => (error instanceof HealthError ? new Error(`${error.message}${error.hint ? `. ${error.hint}` : ""}`) : error);

  bb.rpc.register(rpcContract, {
    snapshot: () => snapshot(),
    createDiary: async () => {
      try {
        return { threadId: await serialized(createDiary) };
      } catch (error) {
        throw asRpcError(error);
      }
    },
    deleteEntry: async ({ entryId }) => {
      try {
        await serialized(() => removeEntries([entryId]));
        return { ok: true as const };
      } catch (error) {
        throw asRpcError(error);
      }
    },
  });

  // --- CLI -----------------------------------------------------------------
  async function guard(body: () => Promise<{ exitCode: number; stdout?: string }>) {
    try {
      return await body();
    } catch (error) {
      if (error instanceof HealthError) throw new PluginCliError(error.message, { code: error.code, hint: error.hint });
      if (error instanceof z.ZodError) {
        const issue = error.issues[0];
        throw new PluginCliError(`${issue?.path.join(".") ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "invalid value"}`, { code: "invalid_value" });
      }
      throw error;
    }
  }
  const reply = (json: boolean, value: unknown, text: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value) : text });
  const json = { json: { type: "boolean", description: "Print JSON" } } as const;

  /** Goal lines for the metrics just touched. */
  function goalsFor(metricIds: Iterable<string>): string[] {
    const ids = new Set(metricIds);
    const entries = allEntries();
    return config.goals.filter((goal) => ids.has(goal.metric)).map((goal) => goalLine(goalView(goal, entries)));
  }

  function parsePairs(values: readonly string[]): Array<{ m: Metric; raw: string }> {
    const pairs: Array<{ m: Metric; raw: string }> = [];
    for (let i = 0; i < values.length; i++) {
      const value = values[i]!;
      const split = value.indexOf("=");
      if (split > 0) pairs.push({ m: findMetric(config, value.slice(0, split).trim()), raw: value.slice(split + 1) });
      else if (i + 1 < values.length && config.metrics.some((m) => m.id === value)) {
        pairs.push({ m: findMetric(config, value), raw: values[++i]! });
      } else {
        throw new HealthError(`expected <metric>=<value>, got "${value}"`, "bad_pair", "Example: `bb health log weight=78.6 sleep=7.5 bedtime=00:40`.");
      }
    }
    if (pairs.length === 0) throw new HealthError("nothing to log", "bad_pair", "Example: `bb health log weight=78.6`.");
    return pairs;
  }

  const metricOptions = {
    name: { type: "string", description: "Display name, e.g. Вода (max 40 chars)" },
    unit: { type: "string", description: "Unit shown after values, e.g. л, кг, ккал (max 12 chars); '' for none" },
    kind: { type: "enum", values: KINDS, description: "number (default) or time (a clock time like bedtime, HH:MM, dated by the morning the night ends)" },
    agg: {
      type: "enum",
      values: AGGS,
      aliases: ["aggregation"],
      description: "How a day's entries combine: last (default; weight, sleep), sum (food, water, steps), avg, min, max",
    },
    chart: { type: "enum", values: CHARTS, description: "line (default) or bar (good for sums)" },
    decimals: { type: "integer", min: 0, max: 3, description: "Decimals shown, 0–3 (default 1)" },
  } as const;

  bb.cli.register(
    defineCli({
      name: "health",
      summary: "Health diary: log sleep, bedtime, weight, food and other metrics over time; dashboards and goals on the Health page",
      description:
        "Values are logged as entries per metric and day. Each metric combines a day's entries by its aggregation (sum for food, last for weight). Dashboards group metrics into tabs on the Health page; goals track progress. Dates: YYYY-MM-DD, today, yesterday, or -N days.",
      commands: {
        log: cliCommand({
          summary: "Log values: bb health log weight=78.6 sleep=7.5 bedtime=00:40 kcal=650 protein=40",
          positionals: [{ name: "pairs", description: "<metric>=<value> pairs; time metrics take HH:MM, sleep takes 7.5 or 7h30", required: true, variadic: true }],
          options: {
            date: { type: "string", description: "Day the values belong to: YYYY-MM-DD, today, yesterday or -N. Default: today; time metrics date themselves by the night" },
            note: { type: "string", aliases: ["comment"], description: "Short note kept on each entry, e.g. 'обед: борщ' (max 200 chars)" },
            ...json,
          },
          run: ({ positionals, options }, ctx) =>
            guard(() =>
              serialized(async () => {
                const now = new Date();
                const pairs = parsePairs(positionals.pairs);
                const date = options.date ? resolveDate(options.date, now) : null;
                const at = now.toISOString();
                const added: Entry[] = [];
                for (const { m, raw } of pairs) {
                  const value = parseValue(m, raw);
                  const clock = m.kind === "time" ? parseClock(raw) : null;
                  added.push(
                    entrySchema.parse({
                      id: freshEntryId(added),
                      metric: m.id,
                      date: date ?? (clock !== null ? dateForClock(clock, now) : localDate(now)),
                      value,
                      note: options.note?.trim() || undefined,
                      at,
                      threadId: ctx.threadId,
                    }),
                  );
                }
                for (const entry of added) {
                  const key = bucketOf(entry.date);
                  buckets.set(key, [...(buckets.get(key) ?? []), entry]);
                }
                await saveBuckets(added.map((entry) => bucketOf(entry.date)));
                const entries = allEntries();
                const lines = added.map((entry) => {
                  const m = findMetric(config, entry.metric);
                  const total = m.agg === "sum" ? ` → ${formatValue(m, dayValue(m, entry.date, entries))} за ${entry.date === today() ? "сегодня" : entry.date}` : "";
                  return `Logged ${m.name} ${formatValue(m, entry.value)} for ${entry.date} (${entry.id})${total}`;
                });
                const goals = goalsFor(added.map((entry) => entry.metric));
                return reply(options.json, { entries: added }, [...lines, ...(goals.length ? ["Goals:", ...goals.map((g) => `  ${g}`)] : [])].join("\n"));
              }),
            ),
        }),
        entries: cliCommand({
          summary: "List recent entries with their ids (to edit or delete)",
          options: {
            metric: { type: "string", repeatable: true, split: ",", description: "Only these metrics, comma-separated" },
            days: { type: "integer", min: 1, max: 730, description: "How many days back (default 7)" },
            ...json,
          },
          run: ({ options }) =>
            guard(async () => {
              const metrics = options.metric.map((id) => findMetric(config, id).id);
              const from = addDays(today(), -Math.max(0, (options.days ?? 7) - 1));
              const list = allEntries()
                .filter((entry) => entry.date >= from && (metrics.length === 0 || metrics.includes(entry.metric)))
                .sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at))
                .slice(0, 200);
              return reply(options.json, list, list.length ? list.map(entryLine).join("\n") : `No entries since ${from}.`);
            }),
        }),
        edit: cliCommand({
          summary: "Change an entry's value, date or note",
          positionals: [{ name: "entry", description: "Entry id (e-...)", required: true }],
          options: {
            value: { type: "string", description: "New value" },
            date: { type: "string", description: "New date: YYYY-MM-DD, today, yesterday or -N" },
            note: { type: "string", description: "New note; '' clears it" },
            ...json,
          },
          constraints: [{ kind: "at-least-one", options: ["value", "date", "note"] }],
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const { key, index, entry } = findEntry(positionals.entry);
                const m = findMetric(config, entry.metric);
                const next = entrySchema.parse({
                  ...entry,
                  value: options.value !== undefined ? parseValue(m, options.value) : entry.value,
                  date: options.date !== undefined ? resolveDate(options.date, new Date()) : entry.date,
                  note: options.note !== undefined ? options.note.trim() || undefined : entry.note,
                });
                buckets.get(key)!.splice(index, 1);
                const target = bucketOf(next.date);
                buckets.set(target, [...(buckets.get(target) ?? []), next]);
                await saveBuckets([key, target]);
                return reply(options.json, next, `Edited ${entryLine(next)}`);
              }),
            ),
        }),
        delete: cliCommand({
          summary: "Delete entries by id",
          positionals: [{ name: "entries", description: "Entry ids (e-...)", required: true, variadic: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const removed = await removeEntries(positionals.entries.flatMap((value) => value.split(/[\s,]+/)).map((value) => value.trim()).filter(Boolean));
                return reply(options.json, removed, removed.map((entry) => `Deleted ${entryLine(entry)}`).join("\n"));
              }),
            ),
        }),
        status: cliCommand({
          summary: "Today's values and goal progress, for every dashboard or one",
          options: { dashboard: { type: "string", description: "Dashboard id" }, ...json },
          run: ({ options }) =>
            guard(async () => reply(options.json, await snapshot(), statusText(options.dashboard))),
        }),
        history: cliCommand({
          summary: "Daily values of one metric over time",
          positionals: [{ name: "metric", description: "Metric id", required: true }],
          options: { days: { type: "integer", min: 1, max: 730, description: "How many days back (default 30, max 730)" }, ...json },
          run: ({ positionals, options }) =>
            guard(async () => {
              const m = findMetric(config, positionals.metric);
              const from = addDays(today(), -Math.min(730, Math.max(1, options.days ?? 30)) + 1);
              const days = dailyOf(m).filter((day) => day.date >= from);
              const text = days.length ? days.map((day) => `${day.date}  ${formatValue(m, day.value)}`).join("\n") : `No ${m.name} since ${from}.`;
              return reply(options.json, days, text);
            }),
        }),
        "metric list": cliCommand({
          summary: "List metrics",
          options: json,
          run: ({ options }) => guard(async () => reply(options.json, config.metrics, config.metrics.map(metricLine).join("\n"))),
        }),
        "metric add": cliCommand({
          summary: "Add a metric; --dashboard puts it on a dashboard (an existing id, or a new one titled like the metric)",
          positionals: [{ name: "id", description: "Metric id: lowercase latin, e.g. water", required: true }],
          options: {
            ...metricOptions,
            name: { ...metricOptions.name, required: true },
            dashboard: { type: "string", description: "Dashboard id to add it to; a missing one is created with the metric's name" },
            icon: { type: "string", description: "Emoji for a new dashboard" },
            ...json,
          },
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const id = idSchema.parse(positionals.id);
                if (config.metrics.some((m) => m.id === id)) throw new HealthError(`metric "${id}" exists`, "exists", "Change it with `bb health metric edit`.");
                const m = metricSchema.parse({
                  id,
                  name: options.name,
                  unit: options.unit ?? "",
                  kind: options.kind ?? "number",
                  agg: options.agg ?? "last",
                  chart: options.chart ?? (options.agg === "sum" ? "bar" : "line"),
                  decimals: options.decimals ?? (options.kind === "time" ? 0 : 1),
                });
                let dashboards = config.dashboards;
                let note = "";
                if (options.dashboard) {
                  const dashId = idSchema.parse(options.dashboard);
                  const existing = dashboards.find((d) => d.id === dashId);
                  if (existing) {
                    dashboards = dashboards.map((d) => (d.id === dashId ? { ...d, metrics: [...d.metrics, id], charts: d.charts ? [...d.charts, { type: m.chart, metrics: [id] }] : undefined } : d));
                    note = ` Added to dashboard ${dashId}.`;
                  } else {
                    dashboards = [...dashboards, { id: dashId, title: m.name, icon: options.icon, metrics: [id] }];
                    note = ` Created dashboard ${dashId} — a new tab on the Health page.`;
                  }
                }
                await saveConfig({ ...config, metrics: [...config.metrics, m], dashboards });
                return reply(options.json, m, `Added ${metricLine(m)}.${note}`);
              }),
            ),
        }),
        "metric edit": cliCommand({
          summary: "Change a metric's name, unit, aggregation, chart or decimals (kind cannot change)",
          positionals: [{ name: "id", description: "Metric id", required: true }],
          options: { name: metricOptions.name, unit: metricOptions.unit, agg: metricOptions.agg, chart: metricOptions.chart, decimals: metricOptions.decimals, ...json },
          constraints: [{ kind: "at-least-one", options: ["name", "unit", "agg", "chart", "decimals"] }],
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const old = findMetric(config, positionals.id);
                const m = metricSchema.parse({
                  ...old,
                  name: options.name ?? old.name,
                  unit: options.unit ?? old.unit,
                  agg: options.agg ?? old.agg,
                  chart: options.chart ?? old.chart,
                  decimals: options.decimals ?? old.decimals,
                });
                await saveConfig({ ...config, metrics: config.metrics.map((item) => (item.id === m.id ? m : item)) });
                return reply(options.json, m, `Edited ${metricLine(m)}.`);
              }),
            ),
        }),
        "metric remove": cliCommand({
          summary: "Remove a metric with its entries and goals",
          positionals: [{ name: "id", description: "Metric id", required: true }],
          options: { yes: { type: "boolean", description: "Confirm: entries are deleted too" }, ...json },
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const m = findMetric(config, positionals.id);
                const count = allEntries().filter((entry) => entry.metric === m.id).length;
                if (!options.yes) throw new HealthError(`removing ${m.id} deletes its ${count} entries`, "confirm", "Ask the user, then run again with --yes.");
                const dashboards = config.dashboards
                  .map((d) => ({
                    ...d,
                    metrics: d.metrics.filter((id) => id !== m.id),
                    charts: d.charts?.map((c) => ({ ...c, metrics: c.metrics.filter((id) => id !== m.id) })).filter((c) => c.metrics.length),
                  }))
                  .filter((d) => d.metrics.length);
                const touched: string[] = [];
                for (const [key, list] of buckets) {
                  const kept = list.filter((entry) => entry.metric !== m.id);
                  if (kept.length !== list.length) {
                    buckets.set(key, kept);
                    touched.push(key);
                  }
                }
                await saveConfig({
                  ...config,
                  metrics: config.metrics.filter((item) => item.id !== m.id),
                  dashboards,
                  goals: config.goals.filter((goal) => goal.metric !== m.id),
                });
                await saveBuckets(touched);
                return reply(options.json, { removed: m.id, entries: count }, `Removed ${m.name} and ${count} entries.`);
              }),
            ),
        }),
        "dashboard list": cliCommand({
          summary: "List dashboards (tabs on the Health page)",
          options: json,
          run: ({ options }) =>
            guard(async () =>
              reply(options.json, config.dashboards, config.dashboards.map((d) => `${d.id} — ${d.icon ?? ""} ${d.title}: ${d.metrics.join(", ")}`.replace("  ", " ")).join("\n")),
            ),
        }),
        "dashboard add": cliCommand({
          summary: "Add a dashboard (a tab on the Health page) for existing metrics",
          positionals: [{ name: "id", description: "Dashboard id: lowercase latin, e.g. activity", required: true }],
          options: {
            title: { type: "string", required: true, description: "Tab title" },
            metrics: { type: "string", required: true, repeatable: true, split: ",", description: "Metric ids, comma-separated; the first is the headline" },
            icon: { type: "string", description: "Emoji" },
            charts: {
              type: "string",
              description: 'Optional JSON charts: [{"type":"line|bar|stacked","metrics":[ids],"title":"..."}]. Default: one chart per metric. stacked = metrics with the same unit stacked per day',
            },
            ...json,
          },
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const id = idSchema.parse(positionals.id);
                if (config.dashboards.some((d) => d.id === id)) throw new HealthError(`dashboard "${id}" exists`, "exists", "Change it with `bb health dashboard edit`.");
                const dashboard = checkDashboard(config, {
                  id,
                  title: options.title,
                  icon: options.icon,
                  metrics: options.metrics,
                  charts: options.charts ? parseCharts(options.charts) : undefined,
                });
                await saveConfig({ ...config, dashboards: [...config.dashboards, dashboard] });
                return reply(options.json, dashboard, `Added dashboard ${id} "${dashboard.title}" — a new tab on the Health page.`);
              }),
            ),
        }),
        "dashboard edit": cliCommand({
          summary: "Change a dashboard's title, icon, metrics, charts or position",
          positionals: [{ name: "id", description: "Dashboard id", required: true }],
          options: {
            title: { type: "string", description: "Tab title" },
            icon: { type: "string", description: "Emoji; '' clears it" },
            metrics: { type: "string", repeatable: true, split: ",", description: "Metric ids, comma-separated (replaces the list)" },
            charts: { type: "string", description: "JSON charts (replaces them); 'default' for one chart per metric" },
            position: { type: "integer", min: 1, max: 50, description: "Tab position, 1 = first" },
            ...json,
          },
          constraints: [{ kind: "at-least-one", options: ["title", "icon", "metrics", "charts", "position"] }],
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const old = findDashboard(config, positionals.id);
                const dashboard = checkDashboard(config, {
                  ...old,
                  title: options.title ?? old.title,
                  icon: options.icon === undefined ? old.icon : options.icon || undefined,
                  metrics: options.metrics.length ? options.metrics : old.metrics,
                  charts: options.charts === undefined ? old.charts : options.charts === "default" ? undefined : parseCharts(options.charts),
                });
                const rest = config.dashboards.filter((d) => d.id !== old.id);
                const at = options.position !== undefined ? Math.max(0, Math.min(rest.length, options.position - 1)) : config.dashboards.findIndex((d) => d.id === old.id);
                rest.splice(at, 0, dashboard);
                await saveConfig({ ...config, dashboards: rest });
                return reply(options.json, dashboard, `Edited dashboard ${dashboard.id}.`);
              }),
            ),
        }),
        "dashboard remove": cliCommand({
          summary: "Remove a dashboard tab (its metrics and entries stay)",
          positionals: [{ name: "id", description: "Dashboard id", required: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const dashboard = findDashboard(config, positionals.id);
                await saveConfig({ ...config, dashboards: config.dashboards.filter((d) => d.id !== dashboard.id) });
                return reply(options.json, { removed: dashboard.id }, `Removed dashboard ${dashboard.id}. Its metrics and entries stay.`);
              }),
            ),
        }),
        "goal list": cliCommand({
          summary: "List goals with progress",
          options: json,
          run: ({ options }) =>
            guard(async () => {
              const views = config.goals.map((goal) => goalView(goal));
              return reply(options.json, views, views.length ? views.map(goalLine).join("\n") : "No goals.");
            }),
        }),
        "goal set": cliCommand({
          summary: "Add a goal, or change one with --id: bb health goal set weight '<=76' --period by-date --deadline 2026-12-01",
          positionals: [
            { name: "metric", description: "Metric id", required: true },
            { name: "target", description: "Target with a sign: '>=7.5', '<=23:30', '<=2200'", required: true },
          ],
          options: {
            period: {
              type: "enum",
              values: PERIODS,
              required: true,
              description: "day (every day), week-avg (average of the last 7 days), week-sum (total Mon–Sun), by-date (reach the value by --deadline)",
            },
            op: { type: "enum", values: OPS, description: "gte or lte when the target has no sign. by-date default: toward the target from the current value" },
            deadline: { type: "string", aliases: ["by", "due"], description: "by-date: YYYY-MM-DD" },
            baseline: { type: "string", description: "by-date: the starting value progress counts from. Default: the value when the goal is set" },
            id: { type: "string", description: "Goal id to replace (g-...)" },
            ...json,
          },
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                const m = findMetric(config, positionals.metric);
                const parsed = parseGoalTarget(m, positionals.target);
                const now = new Date();
                let op = parsed.op ?? options.op;
                let baseline: number | undefined = options.baseline !== undefined ? parseValue(m, options.baseline) : undefined;
                if (options.period === "by-date") {
                  const current = dailyOf(m).at(-1)?.value;
                  baseline ??= current;
                  if (!op && current !== undefined) op = parsed.target < current ? "lte" : "gte";
                }
                if (!op) throw new HealthError("the target needs a sign", "no_op", "Write the target as '>=7.5' or '<=2200', or pass --op gte|lte.");
                const previous = options.id ? config.goals.find((goal) => goal.id === options.id) : undefined;
                if (options.id && !previous) throw new HealthError(`no goal ${options.id}`, "goal_not_found", "Run `bb health goal list` for ids.");
                const goal: Goal = {
                  id: previous?.id ?? randomId("g", 5),
                  metric: m.id,
                  op,
                  target: parsed.target,
                  period: options.period,
                  deadline: options.deadline ? dateSchema.parse(resolveDate(options.deadline, now)) : undefined,
                  baseline,
                  createdAt: previous?.createdAt ?? now.toISOString(),
                };
                if (goal.period === "by-date" && !goal.deadline) throw new HealthError("by-date goals need --deadline", "no_deadline");
                const goals = previous ? config.goals.map((item) => (item.id === goal.id ? goal : item)) : [...config.goals, goal];
                await saveConfig({ ...config, goals });
                return reply(options.json, goalView(goal), `${previous ? "Changed" : "Added"} goal ${goalLine(goalView(goal))}`);
              }),
            ),
        }),
        "goal remove": cliCommand({
          summary: "Remove a goal",
          positionals: [{ name: "id", description: "Goal id (g-...)", required: true }],
          options: json,
          run: ({ positionals, options }) =>
            guard(() =>
              serialized(async () => {
                if (!config.goals.some((goal) => goal.id === positionals.id)) throw new HealthError(`no goal ${positionals.id}`, "goal_not_found", "Run `bb health goal list` for ids.");
                await saveConfig({ ...config, goals: config.goals.filter((goal) => goal.id !== positionals.id) });
                return reply(options.json, { removed: positionals.id }, `Removed goal ${positionals.id}.`);
              }),
            ),
        }),
        diary: cliCommand({
          summary: "Show the diary thread, or make a thread the diary with --set",
          options: {
            set: { type: "string", placeholder: "thr_...", description: "Thread id to use as the diary; 'here' for the current thread" },
            ...json,
          },
          run: ({ options }, ctx) =>
            guard(() =>
              serialized(async () => {
                if (options.set) {
                  const threadId = options.set === "here" ? ctx.threadId : options.set;
                  if (!threadId) throw new HealthError("not in a thread", "no_thread", "Pass --set thr_...");
                  await bb.sdk.threads.get({ threadId }).catch(() => {
                    throw new HealthError(`no thread ${threadId}`, "thread_not_found");
                  });
                  await saveConfig({ ...config, diaryThreadId: threadId });
                  return reply(options.json, { threadId }, `The diary is now ${threadId}. It shows beside the dashboards on the Health page.`);
                }
                const info = await diaryInfo();
                return reply(options.json, info, info ? `Diary: ${info.title} (${info.threadId})` : "No diary thread yet. Open the Health page and create one, or run `bb health diary --set here`.");
              }),
            ),
        }),
      },
    }),
  );

  function parseCharts(input: string): Dashboard["charts"] {
    let raw: unknown;
    try {
      raw = JSON.parse(input);
    } catch {
      throw new HealthError("--charts is not JSON", "bad_charts", 'Example: [{"type":"stacked","metrics":["protein","fat","carbs"],"title":"БЖУ, г"}]');
    }
    return z.array(chartSchema).max(6).parse(raw);
  }

  bb.log.info(`loaded ${config.metrics.length} metrics, ${allEntries().length} entries`);
}
