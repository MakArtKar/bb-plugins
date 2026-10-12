// Time charts for the Health page: line, bar and stacked bar over a date
// range, with goal reference lines and a hover crosshair, plus a sparkline.
//
// One y-axis per chart. Series colors come from the caller (one fixed color
// per metric); text stays in the foreground tokens.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { addDays, daysBetween, formatValue, shortDate, weekStart, type DayValue, type Metric } from "../model";

export type Series = { metric: Metric; color: string; points: readonly DayValue[] };
export type GoalLine = { value: number; label: string };

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** Averages daily points per week (Monday), for long ranges. */
export function weekly(points: readonly DayValue[]): DayValue[] {
  const byWeek = new Map<string, number[]>();
  for (const point of points) {
    const key = weekStart(point.date);
    byWeek.set(key, [...(byWeek.get(key) ?? []), point.value]);
  }
  return [...byWeek].map(([date, values]) => ({ date, value: values.reduce((a, b) => a + b, 0) / values.length }));
}

type Slot = { date: string; values: (number | null)[] };

/** Range slots (days or weeks) with each series' value. */
function slotsOf(series: readonly Series[], from: string, to: string, byWeek: boolean): Slot[] {
  const step = byWeek ? 7 : 1;
  const start = byWeek ? weekStart(from) : from;
  const maps = series.map((s) => new Map((byWeek ? weekly(s.points) : s.points).map((p) => [p.date, p.value])));
  const slots: Slot[] = [];
  for (let date = start; date <= to; date = addDays(date, step)) slots.push({ date, values: maps.map((map) => map.get(date) ?? null) });
  return slots;
}

function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) ticks.push(Number(t.toFixed(6)));
  return ticks;
}

export function TimeChart({
  type,
  series,
  goals = [],
  from,
  to,
  height = 180,
}: {
  type: "line" | "bar" | "stacked";
  series: readonly Series[];
  goals?: readonly GoalLine[];
  from: string;
  to: string;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const byWeek = daysBetween(from, to) > 120;
  const slots = useMemo(() => slotsOf(series, from, to, byWeek), [series, from, to, byWeek]);
  const metric = series[0]!.metric;
  const pad = { l: 44, r: 10, t: 10, b: 22 };
  const plotW = Math.max(10, width - pad.l - pad.r);
  const plotH = height - pad.t - pad.b;
  const slotW = plotW / Math.max(1, slots.length);

  const totals = slots.map((slot) => (type === "stacked" ? slot.values.reduce<number>((a, b) => a + (b ?? 0), 0) : null));
  const values = [
    ...slots.flatMap((slot) => slot.values.filter((v): v is number => v !== null)),
    ...totals.filter((v): v is number => v !== null && v > 0),
    ...goals.map((g) => g.value),
  ];
  let lo = values.length ? Math.min(...values) : 0;
  let hi = values.length ? Math.max(...values) : 1;
  if (type !== "line") lo = 0;
  else {
    const span = hi - lo || Math.abs(hi) * 0.1 || 1;
    lo -= span * 0.15;
    hi += span * 0.15;
  }
  if (hi === lo) hi = lo + 1;
  const ticks = metric.kind === "time" ? niceTicks(lo, hi, 4).filter((t) => t % 30 === 0) : niceTicks(lo, hi, 4);
  if (type !== "line") hi = Math.max(hi, ticks.at(-1) ?? hi);
  const X = (i: number) => pad.l + (i + 0.5) * slotW;
  const Y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * plotH;
  const labelEvery = Math.ceil(slots.length / Math.max(2, Math.floor(plotW / 70)));
  const hasData = values.length > goals.length;

  const marks: ReactNode[] = [];
  if (width > 0 && hasData) {
    if (type === "line") {
      series.forEach((s, si) => {
        const pts = slots.map((slot, i) => (slot.values[si] === null ? null : ([X(i), Y(slot.values[si]!)] as const))).filter((p) => p !== null);
        if (pts.length > 1) {
          marks.push(<path key={`l${si}`} d={pts.map((p, i) => `${i ? "L" : "M"}${p[0]} ${p[1]}`).join("")} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />);
        }
        const r = pts.length > 40 ? 0 : 3;
        pts.forEach((p, i) => {
          const last = i === pts.length - 1;
          if (r || last) marks.push(<circle key={`p${si}-${i}`} cx={p[0]} cy={p[1]} r={last ? 4 : r} fill={s.color} stroke="var(--hp-surface)" strokeWidth={last ? 2 : 1} />);
        });
      });
    } else {
      const bw = Math.max(2, Math.min(28, slotW - 2));
      slots.forEach((slot, i) => {
        let base = 0;
        slot.values.forEach((v, si) => {
          if (v === null || v <= 0) return;
          const y0 = Y(base);
          const y1 = Y(base + v);
          base += v;
          const top = type !== "stacked" || slot.values.slice(si + 1).every((next) => !next);
          const h = Math.max(1, y0 - y1 - (type === "stacked" && !top ? 2 : 0));
          const rr = top ? Math.min(4, bw / 2, h) : 0;
          const x = X(i) - bw / 2;
          const y = y0 - h;
          marks.push(
            <path
              key={`b${si}-${i}`}
              d={`M${x} ${y0}V${y + rr}q0 -${rr} ${rr} -${rr}H${x + bw - rr}q${rr} 0 ${rr} ${rr}V${y0}Z`}
              fill={series[si]!.color}
              opacity={hover === null || hover === i ? 1 : 0.55}
            />,
          );
        });
      });
    }
  }

  const tip =
    hover !== null && slots[hover] ? (
      <div
        className="pointer-events-none absolute top-0 z-10 rounded-md border border-border bg-popover px-2 py-1 text-xs shadow-sm"
        style={{ left: Math.min(Math.max(0, X(hover) + 10), Math.max(0, width - 170)) }}
      >
        <div className="text-muted-foreground">{byWeek ? `неделя с ${shortDate(slots[hover].date)}` : shortDate(slots[hover].date)}</div>
        {series.map((s, si) => (
          <div key={s.metric.id} className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="inline-block size-2 rounded-sm" style={{ background: s.color }} />
            {series.length > 1 ? <span className="text-muted-foreground">{s.metric.name}</span> : null}
            <span className="font-medium tabular-nums">{formatValue(s.metric, slots[hover].values[si])}</span>
          </div>
        ))}
        {type === "stacked" && totals[hover] ? <div className="text-muted-foreground">всего {formatValue(metric, totals[hover])}</div> : null}
      </div>
    ) : null;

  return (
    <div ref={ref} className="relative w-full select-none">
      {width > 0 ? (
        <svg
          width={width}
          height={height}
          className="block"
          onMouseMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const i = Math.floor((event.clientX - box.left - pad.l) / slotW);
            setHover(i >= 0 && i < slots.length ? i : null);
          }}
          onMouseLeave={() => setHover(null)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={width - pad.r} y1={Y(t)} y2={Y(t)} stroke="var(--hp-grid)" />
              <text x={pad.l - 6} y={Y(t) + 3} textAnchor="end" className="fill-muted-foreground text-[10px] tabular-nums">
                {formatValue(metric, t, false)}
              </text>
            </g>
          ))}
          {slots.map((slot, i) =>
            i % labelEvery === 0 ? (
              <text key={slot.date} x={X(i)} y={height - 6} textAnchor="middle" className="fill-muted-foreground text-[10px]">
                {shortDate(slot.date)}
              </text>
            ) : null,
          )}
          {hover !== null ? <line x1={X(hover)} x2={X(hover)} y1={pad.t} y2={pad.t + plotH} stroke="var(--hp-crosshair)" /> : null}
          {marks}
          {goals.map((g) => (
            <g key={g.label}>
              <line x1={pad.l} x2={width - pad.r} y1={Y(g.value)} y2={Y(g.value)} stroke="var(--hp-goal)" strokeDasharray="4 3" />
              <text x={width - pad.r} y={Y(g.value) - 4} textAnchor="end" className="fill-muted-foreground text-[10px]">
                {g.label}
              </text>
            </g>
          ))}
          {!hasData ? (
            <text x={pad.l + plotW / 2} y={pad.t + plotH / 2} textAnchor="middle" className="fill-muted-foreground text-xs">
              Нет данных за этот период
            </text>
          ) : null}
        </svg>
      ) : (
        <div style={{ height }} />
      )}
      {tip}
    </div>
  );
}

/** A small trend line or bars without axes, for Overview cards. */
export function Sparkline({ series, from, to, type, goal, height = 40 }: { series: Series; from: string; to: string; type: "line" | "bar"; goal?: number; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const slots = useMemo(() => slotsOf([series], from, to, false), [series, from, to]);
  const values = slots.map((slot) => slot.values[0]).filter((v): v is number => v !== null);
  const all = goal !== undefined ? [...values, goal] : values;
  let lo = type === "bar" ? 0 : Math.min(...all);
  let hi = Math.max(...all);
  if (type === "line") {
    const span = hi - lo || 1;
    lo -= span * 0.1;
    hi += span * 0.1;
  }
  if (hi === lo) hi = lo + 1;
  const slotW = width / Math.max(1, slots.length);
  const X = (i: number) => (i + 0.5) * slotW;
  const Y = (v: number) => 2 + (1 - (v - lo) / (hi - lo)) * (height - 4);
  return (
    <div ref={ref} className="w-full">
      {width > 0 && values.length ? (
        <svg width={width} height={height} className="block">
          {goal !== undefined ? <line x1={0} x2={width} y1={Y(goal)} y2={Y(goal)} stroke="var(--hp-goal)" strokeDasharray="3 3" /> : null}
          {type === "line" ? (
            <path
              d={slots
                .map((slot, i) => (slot.values[0] === null ? null : `${X(i)} ${Y(slot.values[0]!)}`))
                .filter(Boolean)
                .map((p, i) => `${i ? "L" : "M"}${p}`)
                .join("")}
              fill="none"
              stroke={series.color}
              strokeWidth={2}
              strokeLinejoin="round"
            />
          ) : (
            slots.map((slot, i) =>
              slot.values[0] ? (
                <rect key={slot.date} x={X(i) - Math.max(1, slotW - 2) / 2} width={Math.max(1, slotW - 2)} y={Y(slot.values[0])} height={Y(0) - Y(slot.values[0])} rx={1.5} fill={series.color} />
              ) : null,
            )
          )}
        </svg>
      ) : (
        <div style={{ height }} className="flex items-center text-xs text-muted-foreground">
          нет данных
        </div>
      )}
    </div>
  );
}

/** Calls `onDayChange` just after local midnight. */
export function useMidnight(onDayChange: () => void): void {
  const [day, setDay] = useState(() => new Date().toDateString());
  useEffect(() => {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    const timer = setTimeout(() => {
      setDay(new Date().toDateString());
      onDayChange();
    }, next.getTime() - now.getTime());
    return () => clearTimeout(timer);
  }, [day, onDayChange]);
}
