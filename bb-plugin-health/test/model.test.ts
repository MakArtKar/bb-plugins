import { describe, expect, it } from "vitest";
import {
  addDays,
  clockToValue,
  daily,
  dateForClock,
  defaultConfig,
  describeGoal,
  evaluateGoal,
  findMetric,
  formatClock,
  formatValue,
  makeEntry,
  parseGoalTarget,
  parseValue,
  resolveDate,
  weekStart,
  type Entry,
  type Goal,
} from "../src/model";

const now = new Date(2026, 9, 11, 9, 30); // Sun 11 Oct 2026, 09:30
const config = defaultConfig(now);
const m = (id: string) => findMetric(config, id);
let seq = 0;
const entry = (metric: string, date: string, value: number, at = `${date}T10:00:00.000Z`): Entry => ({
  id: `e-${String(seq++).padStart(6, "0")}`,
  metric,
  date,
  value,
  at,
});
const goal = (rest: Partial<Goal> & Pick<Goal, "metric" | "op" | "target" | "period">): Goal => ({
  id: "g-test",
  createdAt: "2026-10-01T08:00:00.000Z",
  ...rest,
});

describe("dates", () => {
  it("resolves relative dates", () => {
    expect(resolveDate("today", now)).toBe("2026-10-11");
    expect(resolveDate("вчера", now)).toBe("2026-10-10");
    expect(resolveDate("-3", now)).toBe("2026-10-08");
    expect(resolveDate("2026-02-28", now)).toBe("2026-02-28");
    expect(() => resolveDate("2026-02-30", now)).toThrow();
  });
  it("finds the Monday of a week", () => {
    expect(weekStart("2026-10-11")).toBe("2026-10-05");
    expect(weekStart("2026-10-05")).toBe("2026-10-05");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("bedtime across midnight", () => {
  it("orders evening before night", () => {
    expect(clockToValue(23 * 60 + 30)).toBeLessThan(clockToValue(40));
    expect(formatClock(clockToValue(40))).toBe("00:40");
    expect(formatClock(clockToValue(23 * 60 + 30))).toBe("23:30");
  });
  it("dates the night by the morning it ends", () => {
    // Logged on Sunday morning: both 23:30 (Saturday) and 00:40 are Sunday's night.
    expect(dateForClock(23 * 60 + 30, now)).toBe("2026-10-11");
    expect(dateForClock(40, now)).toBe("2026-10-11");
    // Logged right when going to bed on Sunday evening: Monday's night.
    expect(dateForClock(23 * 60 + 30, new Date(2026, 9, 11, 23, 35))).toBe("2026-10-12");
    expect(dateForClock(40, new Date(2026, 9, 12, 0, 45))).toBe("2026-10-12");
  });
  it("averages across midnight", () => {
    const days = daily(m("bedtime"), [entry("bedtime", "2026-10-10", clockToValue(23 * 60 + 30)), entry("bedtime", "2026-10-11", clockToValue(30))]);
    const g = goal({ metric: "bedtime", op: "lte", target: clockToValue(23 * 60 + 30), period: "week-avg" });
    const result = evaluateGoal(g, m("bedtime"), days, "2026-10-11");
    expect(formatClock(result.current!)).toBe("00:00");
    expect(result.status).toBe("behind");
  });
});

describe("values", () => {
  it("parses numbers and durations", () => {
    expect(parseValue(m("weight"), "78,6")).toBe(78.6);
    expect(parseValue(m("sleep"), "7ч30")).toBe(7.5);
    expect(parseValue(m("sleep"), "7h")).toBe(7);
    expect(parseValue(m("bedtime"), "00:40")).toBe(clockToValue(40));
    expect(() => parseValue(m("bedtime"), "7.5")).toThrow();
    expect(() => parseValue(m("weight"), "abc")).toThrow();
  });
  it("formats with units", () => {
    expect(formatValue(m("weight"), 78.64)).toBe("78,6 кг");
    expect(formatValue(m("kcal"), 2350)).toMatch(/^2\s350 ккал$/);
    expect(formatValue(m("weight"), null)).toBe("—");
  });
  it("parses goal expressions", () => {
    expect(parseGoalTarget(m("sleep"), ">=7.5")).toEqual({ op: "gte", target: 7.5 });
    expect(parseGoalTarget(m("bedtime"), "<= 23:30")).toEqual({ op: "lte", target: clockToValue(23 * 60 + 30) });
    expect(parseGoalTarget(m("weight"), "76")).toEqual({ op: undefined, target: 76 });
  });
});

describe("entries", () => {
  it("drop undefined optional keys", () => {
    const made = makeEntry({ id: "e-abc123", metric: "steps", date: "2026-10-11", value: 8532, note: undefined, at: "2026-10-11T10:00:00.000Z", threadId: undefined });
    expect(Object.keys(made).sort()).toEqual(["at", "date", "id", "metric", "value"]);
    expect(makeEntry({ ...made, threadId: "thr_x" }).threadId).toBe("thr_x");
  });
});

describe("daily aggregation", () => {
  it("sums meals and keeps the last weighing", () => {
    const entries = [
      entry("kcal", "2026-10-10", 600, "2026-10-10T08:00:00Z"),
      entry("kcal", "2026-10-10", 900, "2026-10-10T13:00:00Z"),
      entry("kcal", "2026-10-11", 400),
      entry("weight", "2026-10-10", 79.0, "2026-10-10T07:00:00Z"),
      entry("weight", "2026-10-10", 78.6, "2026-10-10T21:00:00Z"),
    ];
    expect(daily(m("kcal"), entries)).toEqual([
      { date: "2026-10-10", value: 1500 },
      { date: "2026-10-11", value: 400 },
    ]);
    expect(daily(m("weight"), entries)).toEqual([{ date: "2026-10-10", value: 78.6 }]);
  });
});

describe("goals", () => {
  it("day goals count good days of the last week", () => {
    const days = ["05", "06", "07", "08", "09", "10", "11"].map((d, i) => ({ date: `2026-10-${d}`, value: i % 2 ? 2500 : 2000 }));
    const result = evaluateGoal(goal({ metric: "kcal", op: "lte", target: 2200, period: "day" }), m("kcal"), days, "2026-10-11");
    expect(result.detail).toBe("4 из 7 дней в норме");
    expect(result.status).toBe("on-track");
    expect(result.progress).toBeCloseTo(4 / 7);
    // One good day of one logged are not a met weekly goal.
    const short = evaluateGoal(goal({ metric: "kcal", op: "lte", target: 2200, period: "day" }), m("kcal"), days.slice(-3, -2), "2026-10-11");
    expect(short.status).toBe("on-track");
  });
  it("week-avg goals average the last 7 days with data", () => {
    const days = [
      { date: "2026-10-01", value: 4 }, // outside the window
      { date: "2026-10-09", value: 7 },
      { date: "2026-10-10", value: 8 },
    ];
    const result = evaluateGoal(goal({ metric: "sleep", op: "gte", target: 7.5, period: "week-avg" }), m("sleep"), days, "2026-10-11");
    expect(result.current).toBe(7.5);
    expect(result.status).toBe("met");
  });
  it("week-sum goals sum Monday to today", () => {
    const days = [
      { date: "2026-10-04", value: 1000 }, // last week
      { date: "2026-10-06", value: 100 },
      { date: "2026-10-08", value: 120 },
    ];
    const result = evaluateGoal(goal({ metric: "protein", op: "gte", target: 700, period: "week-sum" }), m("protein"), days, "2026-10-11");
    expect(result.current).toBe(220);
    expect(result.status).toBe("on-track");
  });
  it("by-date goals measure from the baseline", () => {
    const days = [
      { date: "2026-10-01", value: 82 },
      { date: "2026-10-11", value: 80 },
    ];
    const g = goal({ metric: "weight", op: "lte", target: 76, period: "by-date", deadline: "2026-12-01" });
    const result = evaluateGoal(g, m("weight"), days, "2026-10-11");
    expect(result.progress).toBeCloseTo(2 / 6);
    expect(result.detail).toContain("осталось 4 кг");
    expect(result.status).toBe("on-track");
    expect(describeGoal(g, m("weight"))).toBe("76 кг к 1 дек");
    expect(evaluateGoal(g, m("weight"), [...days, { date: "2026-10-12", value: 75.8 }], "2026-10-12").status).toBe("met");
    // Too slow after a week: 82 → 81.9 in 10 days, 5.9 kg left in 51 days.
    expect(evaluateGoal(g, m("weight"), [days[0]!, { date: "2026-10-11", value: 81.9 }], "2026-10-11").status).toBe("behind");
    // Just set: no progress yet is not behind.
    const fresh = goal({ ...g, createdAt: "2026-10-11T08:00:00.000Z", baseline: 80 });
    expect(evaluateGoal(fresh, m("weight"), days, "2026-10-11").status).toBe("on-track");
  });
  it("reports no data", () => {
    expect(evaluateGoal(goal({ metric: "sleep", op: "gte", target: 7, period: "day" }), m("sleep"), [], "2026-10-11").status).toBe("no-data");
  });
});
