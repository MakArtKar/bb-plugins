import { describe, expect, it } from "vitest";
import type { Pace } from "../src/model";
import { formatRate, observePace, slowText, type Slow } from "../src/pace";

const T0 = Date.parse("2026-09-27T12:00:00Z");
const OPTIONS = { slowFactor: 1.5, slowMinutes: 30 };

/**
 * Feed one reading every `poll` minutes. `rate(minute)` is the true step rate
 * (steps/s) at that minute; the run logs its step every `logEvery` steps.
 */
function simulate(rate: (minute: number) => number, minutes: number, { poll = 2, logEvery = 1, options = OPTIONS } = {}) {
  let pace: Pace | null = null;
  let step = 5000;
  const fired: Array<Slow & { minute: number }> = [];
  for (let minute = 0; minute <= minutes; minute += poll) {
    const logged = Math.floor(step / logEvery) * logEvery;
    const out = observePace(pace, { at: T0 + minute * 60_000, step: logged, stepKey: "trainer/global_step" }, options);
    pace = out.pace;
    if (out.slow) fired.push({ ...out.slow, minute });
    for (let m = minute; m < minute + poll; m++) step += rate(m) * 60;
  }
  return { pace: pace!, fired };
}

describe("observePace", () => {
  it("says nothing about a steady run", () => {
    expect(simulate(() => 1.2, 600).fired).toEqual([]);
  });

  it("reports a run that became 2x slower, after slowMinutes and not before", () => {
    const { fired } = simulate((m) => (m < 120 ? 1 : 0.5), 300);
    expect(fired[0]!.minute).toBeGreaterThanOrEqual(150);
    expect(fired[0]!.minute).toBeLessThanOrEqual(165);
    expect(fired[0]!.typical).toBeCloseTo(1, 1);
    expect(fired[0]!.recent).toBeCloseTo(0.5, 1);
    expect(fired[0]!.minutes).toBeGreaterThanOrEqual(30);
  });

  it("reports a run whose step stopped", () => {
    const { fired } = simulate((m) => (m < 120 ? 1 : 0), 200);
    expect(fired[0]!.minute).toBeGreaterThanOrEqual(150);
    expect(fired[0]!.minute).toBeLessThanOrEqual(160);
    expect(fired[0]!.recent).toBe(0);
    expect(slowText(fired[0]!)).toMatch(/^no step progress for 3\d min \(typical 1\.00 steps\/s\)$/);
  });

  it("ignores a slowdown below slowFactor", () => {
    expect(simulate((m) => (m < 120 ? 1 : 0.75), 600).fired).toEqual([]);
  });

  it("ignores pauses shorter than slowMinutes (validation, checkpoints)", () => {
    // 10 min of validation every hour.
    expect(simulate((m) => (m % 60 < 10 ? 0 : 1), 600).fired).toEqual([]);
    // 25 min every two hours.
    expect(simulate((m) => (m % 120 >= 90 && m % 120 < 115 ? 0 : 1), 600).fired).toEqual([]);
    // Slow for 20 min, then back to normal.
    const { pace, fired } = simulate((m) => (m >= 120 && m < 140 ? 0.3 : 1), 240);
    expect(fired).toEqual([]);
    expect(pace.slowFrom).toBeNull();
  });

  it("reports a pause longer than slowMinutes (the documented limit)", () => {
    expect(simulate((m) => (m >= 120 && m < 165 ? 0 : 1), 300).fired.length).toBeGreaterThan(0);
  });

  it("gives no verdict without enough history", () => {
    // Stops after 20 min: there are not 30 min of history before the recent window.
    const { fired } = simulate((m) => (m < 20 ? 1 : 0), 55);
    expect(fired).toEqual([]);
  });

  it("gives no verdict for a run that logs its step rarely", () => {
    // One logged step value per 15 min: between two logs the run looks paused.
    const sparse = simulate((m) => (m < 300 ? 1 : 0), 600, { logEvery: 900 });
    expect(sparse.fired).toEqual([]);
    expect(sparse.pace.advances / sparse.pace.polls).toBeLessThan(0.5);
  });

  it("starts over when the step goes back or the step key changes", () => {
    let { pace } = simulate(() => 1, 120);
    expect(pace.polls).toBe(60);
    const at = T0 + 122 * 60_000;
    // Resumed from an earlier checkpoint.
    let out = observePace(pace, { at, step: 100, stepKey: "trainer/global_step" }, OPTIONS);
    expect(out).toEqual({ pace: { stepKey: "trainer/global_step", first: [at, 100], moving: null, polls: 0, advances: 0, recent: [[at, 100]], slowFrom: null, typical: null }, slow: null });
    out = observePace(pace, { at, step: 999_999, stepKey: "_step" }, OPTIONS);
    expect(out.pace).toMatchObject({ stepKey: "_step", first: [at, 999_999], polls: 0 });
    pace = out.pace;
  });

  it("marks the first reading at which the step moved", () => {
    // wandb shows the previous attempt's step 3350 for 20 min, then the new attempt passes it.
    let pace = observePace(null, { at: T0, step: 3350, stepKey: "_step" }, OPTIONS).pace;
    for (let minute = 2; minute <= 20; minute += 2) pace = observePace(pace, { at: T0 + minute * 60_000, step: 3350, stepKey: "_step" }, OPTIONS).pace;
    expect(pace.moving).toBeNull();
    pace = observePace(pace, { at: T0 + 22 * 60_000, step: 3400, stepKey: "_step" }, OPTIONS).pace;
    pace = observePace(pace, { at: T0 + 24 * 60_000, step: 3450, stepKey: "_step" }, OPTIONS).pace;
    expect(pace.moving).toEqual([T0 + 22 * 60_000, 3400]);
  });

  it("ignores readings taken right after another (a forced check)", () => {
    const { pace } = simulate(() => 1, 120);
    const last = pace.recent[pace.recent.length - 1]!;
    const out = observePace(pace, { at: last[0] + 10_000, step: last[1], stepKey: pace.stepKey }, OPTIONS);
    expect(out).toEqual({ pace, slow: null });
  });

  it("does not report a run that trained on while the monitor was down", () => {
    let { pace } = simulate(() => 1, 120);
    const last = pace.recent[pace.recent.length - 1]!;
    // Three hours without a reading; the run kept its rate.
    let at = last[0] + 180 * 60_000;
    let step = last[1] + 180 * 60;
    for (let i = 0; i < 40; i++) {
      const out = observePace(pace, { at, step, stepKey: pace.stepKey }, OPTIONS);
      expect(out.slow).toBeNull();
      pace = out.pace;
      at += 120_000;
      step += 120;
    }
    expect(pace.slowFrom).toBeNull();
  });

  it("keeps a bounded number of readings for any window", () => {
    const day = simulate(() => 1, 3000, { poll: 1, options: { slowFactor: 1.5, slowMinutes: 1440 } });
    expect(day.pace.recent.length).toBeLessThanOrEqual(34);
    expect(simulate(() => 1, 3000, { poll: 1 }).pace.recent.length).toBeLessThanOrEqual(12);
  });

  it("uses slowFactor and slowMinutes", () => {
    const strict = simulate((m) => (m < 120 ? 1 : 0.75), 400, { options: { slowFactor: 1.2, slowMinutes: 30 } });
    expect(strict.fired.length).toBeGreaterThan(0);
    const patient = simulate((m) => (m < 120 ? 1 : 0.5), 400, { options: { slowFactor: 1.5, slowMinutes: 90 } });
    expect(patient.fired[0]!.minute).toBeGreaterThanOrEqual(210);
  });
});

describe("rate text", () => {
  it("formats rates and the slow phrase", () => {
    expect(formatRate(1.2)).toBe("1.20 steps/s");
    expect(formatRate(0.41)).toBe("24.6 steps/min");
    expect(formatRate(0.001)).toBe("3.6 steps/h");
    expect(slowText({ recent: 0.4, typical: 1.2, minutes: 35 })).toBe("24.0 steps/min for the last 35 min, typical 1.20 steps/s (3.0x slower)");
  });
});
