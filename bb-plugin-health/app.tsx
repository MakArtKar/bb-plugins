// bb-plugin-health — the Health page.
//
// - Page (sidebar): tabs "Обзор" (a card per dashboard: headline value,
//   30-day sparkline, goal progress) and one tab per dashboard (values, goals,
//   charts with a period switch, recent entries).
// - Right panel: a fixed "Дневник" tab with the diary thread (ThreadChat).
//   The user writes there; the agent logs with `bb health`, and the server's
//   "health-changed" event refreshes the page live.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  experimental_useAppPanel as useAppPanel,
  ThreadChat,
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { GoalView, rpcContract, Snapshot } from "./server";
import { addDays, formatValue, shortDate, type DayValue, type Entry, type Metric } from "./src/model";
import { Sparkline, TimeChart, useMidnight, type GoalLine, type Series } from "./src/view/charts";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";

const CHANGED = "health-changed";
const PAGE_PATH = "health";
const PANEL_ID = "health";
const DIARY_TAB = { panelId: PANEL_ID, id: "diary" } as const;

// Categorical slots in fixed order (validated set); a metric keeps its slot
// by its position in the metric list, so filters never repaint it.
const PALETTE_CSS = `
.hp-root{--hp-s1:#2a78d6;--hp-s2:#eb6834;--hp-s3:#1baf7a;--hp-s4:#eda100;--hp-s5:#e87ba4;--hp-s6:#008300;--hp-s7:#6250d6;--hp-s8:#e34948;
--hp-surface:var(--background,#fcfcfb);--hp-grid:color-mix(in srgb,currentColor 9%,transparent);--hp-goal:color-mix(in srgb,currentColor 55%,transparent);--hp-crosshair:color-mix(in srgb,currentColor 30%,transparent);--hp-track:color-mix(in srgb,currentColor 10%,transparent)}
.dark .hp-root,[data-theme="dark"] .hp-root{--hp-s1:#3987e5;--hp-s2:#d95926;--hp-s3:#199e70;--hp-s4:#c98500;--hp-s5:#d55181;--hp-s6:#008300;--hp-s7:#9085e9;--hp-s8:#e66767}
`;

const RANGES = [
  { id: "7", label: "7д", days: 7 },
  { id: "30", label: "30д", days: 30 },
  { id: "90", label: "90д", days: 90 },
  { id: "365", label: "год", days: 365 },
  { id: "all", label: "всё", days: null },
] as const;
type RangeId = (typeof RANGES)[number]["id"];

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
  useMidnight(refetch);
  return { snapshot, error };
}

type Model = {
  snapshot: Snapshot;
  metric: (id: string) => Metric;
  color: (id: string) => string;
  series: (id: string) => DayValue[];
  goalsOf: (id: string) => GoalView[];
};

function useModel(snapshot: Snapshot | null): Model | null {
  return useMemo(() => {
    if (!snapshot) return null;
    const byId = new Map(snapshot.metrics.map((m, i) => [m.id, { m, slot: (i % 8) + 1 }]));
    return {
      snapshot,
      metric: (id) => byId.get(id)?.m ?? { id, name: id, unit: "", kind: "number", agg: "last", chart: "line", decimals: 1 },
      color: (id) => `var(--hp-s${byId.get(id)?.slot ?? 1})`,
      series: (id) => snapshot.series[id] ?? [],
      goalsOf: (id) => snapshot.goals.filter((view) => view.goal.metric === id),
    };
  }, [snapshot]);
}

/** Today's value, else the latest with its date. */
function latest(points: readonly DayValue[], today: string): { value: number | null; date: string | null } {
  const last = points.at(-1);
  if (!last) return { value: null, date: null };
  return { value: last.value, date: last.date === today ? null : last.date };
}

// --- small pieces -----------------------------------------------------------

const STATUS: Record<GoalView["progress"]["status"], { icon: string; label: string }> = {
  met: { icon: "✓", label: "достигнута" },
  "on-track": { icon: "◔", label: "в процессе" },
  behind: { icon: "!", label: "отстаёт" },
  "no-data": { icon: "·", label: "нет данных" },
};

function ProgressBar({ value, color }: { value: number; color: string }) {
  return (
    <div className="h-1.5 overflow-hidden rounded-full" style={{ background: "var(--hp-track)" }}>
      <div className="h-full rounded-full" style={{ width: `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`, background: color }} />
    </div>
  );
}

function GoalRow({ view, color }: { view: GoalView; color: string }) {
  const status = STATUS[view.progress.status];
  return (
    <div className="space-y-1.5 rounded-lg border border-border px-3 py-2">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span>🎯 {view.text}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {status.icon} {status.label}
        </span>
      </div>
      <ProgressBar value={view.progress.progress} color={color} />
      <div className="text-xs text-muted-foreground">{view.progress.detail}</div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full min-h-40 items-center justify-center p-6 text-center text-sm text-muted-foreground">{children}</div>;
}

// --- Overview ---------------------------------------------------------------

function OverviewCard({ model, dashboardId, onOpen }: { model: Model; dashboardId: string; onOpen: () => void }) {
  const { snapshot } = model;
  const dashboard = snapshot.dashboards.find((d) => d.id === dashboardId)!;
  const head = model.metric(dashboard.metrics[0]!);
  const now = latest(model.series(head.id), snapshot.today);
  const goal = model.goalsOf(head.id)[0] ?? dashboard.metrics.flatMap((id) => model.goalsOf(id))[0];
  const sparkGoal = goal && goal.goal.metric === head.id && goal.goal.period !== "week-sum" ? goal.goal.target : undefined;
  const others = dashboard.metrics.slice(1).map(model.metric);
  return (
    <button type="button" onClick={onOpen} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 text-left transition-colors hover:border-foreground/30">
      <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-2 rounded-sm" style={{ background: model.color(head.id) }} />
          {dashboard.icon ? <span>{dashboard.icon}</span> : null}
          {dashboard.title}
        </span>
        {goal ? (
          <span className="text-xs">
            {STATUS[goal.progress.status].icon} {Math.round(goal.progress.progress * 100)}%
          </span>
        ) : null}
      </div>
      <div className="flex items-baseline gap-2">
        <span className="text-2xl font-semibold tabular-nums">{formatValue(head, now.value)}</span>
        <span className="text-xs text-muted-foreground">{now.value === null ? "" : now.date ? shortDate(now.date) : "сегодня"}</span>
      </div>
      {others.length ? (
        <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
          {others.map((m) => (
            <span key={m.id}>
              {m.name} <span className="tabular-nums text-foreground">{formatValue(m, latest(model.series(m.id), snapshot.today).value)}</span>
            </span>
          ))}
        </div>
      ) : null}
      <Sparkline
        series={{ metric: head, color: model.color(head.id), points: model.series(head.id) }}
        from={addDays(snapshot.today, -29)}
        to={snapshot.today}
        type={head.chart}
        goal={sparkGoal}
      />
      {goal ? (
        <div className="space-y-1">
          <ProgressBar value={goal.progress.progress} color={model.color(goal.goal.metric)} />
          <div className="truncate text-xs text-muted-foreground">
            {goal.text} · {goal.progress.detail}
          </div>
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">Цели нет — попросите в дневнике</div>
      )}
    </button>
  );
}

function Overview({ model, open }: { model: Model; open: (id: string) => void }) {
  const { dashboards } = model.snapshot;
  if (dashboards.length === 0) return <Empty>Дашбордов нет. Попросите в дневнике добавить, например, «дашборд воды, цель 2 л в день».</Empty>;
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3">
      {dashboards.map((d) => (
        <OverviewCard key={d.id} model={model} dashboardId={d.id} onOpen={() => open(d.id)} />
      ))}
    </div>
  );
}

// --- Dashboard ----------------------------------------------------------------

function EntriesTable({ model, entries }: { model: Model; entries: readonly Entry[] }) {
  const rpc = useRpc<typeof rpcContract>();
  const [error, setError] = useState<string | null>(null);
  if (entries.length === 0) return <div className="text-sm text-muted-foreground">Записей пока нет.</div>;
  return (
    <div>
      {error ? <p className="mb-2 text-sm text-destructive">{error}</p> : null}
      <table className="w-full text-sm">
        <tbody>
          {entries.map((entry) => {
            const m = model.metric(entry.metric);
            return (
              <tr key={entry.id} className="group border-b border-border last:border-0">
                <td className="py-1.5 pr-3 text-muted-foreground">{shortDate(entry.date)}</td>
                <td className="py-1.5 pr-3">
                  <span className="mr-1.5 inline-block size-2 rounded-sm" style={{ background: model.color(m.id) }} />
                  {m.name}
                </td>
                <td className="py-1.5 pr-3 tabular-nums">{formatValue(m, entry.value)}</td>
                <td className="max-w-64 truncate py-1.5 pr-2 text-muted-foreground">{entry.note ?? ""}</td>
                <td className="w-8 py-1 text-right">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    aria-label="Удалить запись"
                    onClick={() => {
                      if (!window.confirm(`Удалить запись «${m.name}: ${formatValue(m, entry.value)}» за ${shortDate(entry.date)}?`)) return;
                      rpc.call("deleteEntry", { entryId: entry.id }).catch((cause) => setError(errorText(cause)));
                    }}
                  >
                    <Icon name="X" className="size-3.5" />
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function DashboardView({ model, dashboardId }: { model: Model; dashboardId: string }) {
  const { snapshot } = model;
  const [range, setRange] = useState<RangeId>("30");
  const dashboard = snapshot.dashboards.find((d) => d.id === dashboardId);
  if (!dashboard) return <Empty>Такого дашборда нет.</Empty>;
  const metrics = dashboard.metrics.map(model.metric);
  const first = metrics
    .map((m) => model.series(m.id)[0]?.date)
    .filter((d): d is string => Boolean(d))
    .sort()[0];
  const days = RANGES.find((r) => r.id === range)!.days;
  const from = days ? addDays(snapshot.today, -(days - 1)) : first && first < addDays(snapshot.today, -6) ? first : addDays(snapshot.today, -6);
  const goals = metrics.flatMap((m) => model.goalsOf(m.id));
  const head = metrics[0]!;
  const now = latest(model.series(head.id), snapshot.today);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
          <div className="flex items-baseline gap-2">
            <span className="text-3xl font-semibold tabular-nums">{formatValue(head, now.value)}</span>
            <span className="text-sm text-muted-foreground">{now.value === null ? "нет данных" : now.date ? `последнее: ${shortDate(now.date)}` : "сегодня"}</span>
          </div>
          {metrics.slice(1).map((m) => (
            <div key={m.id} className="flex items-baseline gap-1.5 text-sm">
              <span className="inline-block size-2 rounded-sm" style={{ background: model.color(m.id) }} />
              <span className="text-muted-foreground">{m.name}</span>
              <span className="font-medium tabular-nums">{formatValue(m, latest(model.series(m.id), snapshot.today).value)}</span>
            </div>
          ))}
        </div>
        <div className="flex gap-1" role="group" aria-label="Период">
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              aria-pressed={range === r.id}
              onClick={() => setRange(r.id)}
              className={cn("rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-state-hover", range === r.id && "bg-state-active text-foreground")}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {goals.length ? (
        <div className="grid gap-2 lg:grid-cols-2">
          {goals.map((view) => (
            <GoalRow key={view.goal.id} view={view} color={model.color(view.goal.metric)} />
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
          Целей нет. Напишите в дневнике, например: «цель — {head.name.toLowerCase()} {head.kind === "time" ? "не позже 23:30" : "…"}».
        </div>
      )}

      {dashboard.charts.map((chart, i) => {
        const series: Series[] = chart.metrics.map((id) => ({ metric: model.metric(id), color: model.color(id), points: model.series(id) }));
        const lines: GoalLine[] =
          chart.metrics.length === 1
            ? model
                .goalsOf(chart.metrics[0]!)
                .filter((view) => view.goal.period !== "week-sum")
                .map((view) => ({ value: view.goal.target, label: `цель ${formatValue(model.metric(view.goal.metric), view.goal.target)}` }))
            : [];
        const title = chart.title ?? (chart.metrics.length === 1 ? `${series[0]!.metric.name}${series[0]!.metric.unit ? `, ${series[0]!.metric.unit}` : ""}` : "");
        return (
          <section key={i} className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-3 text-sm">
              <span className="font-medium">{title}</span>
              {series.length > 1
                ? series.map((s) => (
                    <span key={s.metric.id} className="flex items-center gap-1 text-xs text-muted-foreground">
                      <span className="inline-block size-2 rounded-sm" style={{ background: s.color }} />
                      {s.metric.name}
                    </span>
                  ))
                : null}
            </div>
            <TimeChart type={chart.type} series={series} goals={lines} from={from} to={snapshot.today} />
          </section>
        );
      })}

      <section className="space-y-1">
        <div className="text-sm font-medium">Последние записи</div>
        <EntriesTable model={model} entries={snapshot.recent[dashboard.id] ?? []} />
      </section>
    </div>
  );
}

// --- page -------------------------------------------------------------------

function HealthPage({ subPath }: PluginNavPanelProps) {
  const nav = useBbNavigate();
  const panel = useAppPanel();
  const { snapshot, error } = useSnapshot();
  const model = useModel(snapshot);
  const tab = subPath.split("/")[0] ?? "";
  const open = (id: string) => nav.toPluginPanel(PAGE_PATH, { subPath: id });

  return (
    <div className="hp-root flex h-full min-h-0 flex-col">
      <style>{PALETTE_CSS}</style>
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-3 pt-2">
        {[{ id: "", title: "Обзор", icon: undefined as string | undefined }, ...(snapshot?.dashboards ?? [])].map((d) => (
          <button
            key={d.id}
            type="button"
            onClick={() => open(d.id)}
            className={cn(
              "-mb-px shrink-0 whitespace-nowrap border-b-2 border-transparent px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground",
              tab === d.id && "border-foreground text-foreground",
            )}
          >
            {d.icon ? <span className="mr-1">{d.icon}</span> : null}
            {d.title}
          </button>
        ))}
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          className="mb-1 shrink-0 text-muted-foreground"
          onClick={() => panel.openFixedTab({ surface: { kind: "current" }, tab: DIARY_TAB })}
          aria-label="Открыть дневник: записи, дашборды и цели"
        >
          <Icon name="MessageSquare" className="size-4" />
          Дневник
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-4 py-4">
          {error && !model ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : !model ? (
            <Empty>Загрузка…</Empty>
          ) : tab === "" ? (
            <Overview model={model} open={open} />
          ) : (
            <DashboardView key={tab} model={model} dashboardId={tab} />
          )}
        </div>
      </div>
    </div>
  );
}

function DiaryTab(_: PluginNavPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot, error } = useSnapshot();
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  if (!snapshot) return <Empty>{error ?? "Загрузка…"}</Empty>;
  if (snapshot.diary) return <ThreadChat threadId={snapshot.diary.threadId} variant="compact" className="h-full" />;
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      <p className="text-muted-foreground">
        Дневник — тред, в который вы пишете сон, вес и еду, а агент записывает их на дашборды. Там же можно добавить дашборд или цель.
      </p>
      <Button
        disabled={creating}
        onClick={() => {
          setCreating(true);
          setCreateError(null);
          rpc.call("createDiary", {}).then(
            () => setCreating(false),
            (cause) => {
              setCreating(false);
              setCreateError(errorText(cause));
            },
          );
        }}
      >
        {creating ? "Создаю…" : "Создать дневник"}
      </Button>
      {createError ? <p className="text-destructive">{createError}</p> : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: PANEL_ID,
    title: "Health",
    icon: "Activity",
    path: PAGE_PATH,
    component: HealthPage,
    fixedTabs: [{ ...DIARY_TAB, title: "Дневник", icon: "MessageSquare", component: DiaryTab, layout: "flush" }],
  });
});
