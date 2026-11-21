// Step rate for the `slow` event: a pure function of the step readings that
// the monitor takes from wandb at every poll anyway.
//
// - typical rate: the average from the first reading of the attempt to the
//   start of the recent window; frozen while a slow period lasts, so the slow
//   period does not pull it down;
// - recent rate: the average over the recent window (a third of
//   `slowMinutes`, at least 10 min);
// - slow: recent rate x `slowFactor` < typical rate, at every reading for
//   `slowMinutes`. A pause shorter than that (validation, a checkpoint
//   upload) ends the slow period and reports nothing.
//
// There is no verdict, and so no event, while the signal is not robust: less
// than `slowMinutes` of history before the recent window, fewer than 10
// readings, or a step that advances in less than half of the readings (a run
// that logs rarely looks paused between two logs).
import type { Pace } from "./model";

export type Reading = { at: number; step: number; stepKey: string };
/** A slow period that has lasted `slowMinutes`: rates in steps per second. */
export type Slow = { recent: number; typical: number; minutes: number };

const MIN_READINGS = 10;
const MIN_ADVANCE_SHARE = 0.5;

export function observePace(
  pace: Pace | null,
  reading: Reading,
  options: { slowFactor: number; slowMinutes: number },
): { pace: Pace; slow: Slow | null } {
  const { at, step, stepKey } = reading;
  const last = pace?.recent[pace.recent.length - 1];
  // Another step key, or a step that went back (resumed from a checkpoint): start over.
  if (!pace || !last || pace.stepKey !== stepKey || step < last[1]) {
    return {
      pace: { stepKey, first: [at, step], moving: null, polls: 0, advances: 0, recent: [[at, step]], slowFrom: null, typical: null },
      slow: null,
    };
  }
  const slowMs = Math.max(1, options.slowMinutes) * 60_000;
  const windowMs = Math.max(10 * 60_000, slowMs / 3);
  // Readings closer than this (a forced check right after a poll) add nothing, and
  // the spacing keeps `recent` at about 30 readings for any window.
  if (at - last[0] < Math.max(60_000, windowMs / 30)) return { pace, slow: null };

  const next: Pace = { ...pace, recent: [...pace.recent, [at, step]] };
  if (next.moving === null && step > next.first[1]) next.moving = [at, step];
  if (next.slowFrom === null) {
    next.polls += 1;
    if (step > last[1]) next.advances += 1;
  }
  // The recent window starts at the newest reading that is at least one window old.
  let start = -1;
  next.recent.forEach((entry, index) => {
    if (entry[0] <= at - windowMs) start = index;
  });
  if (start < 0) return { pace: next, slow: null };
  next.recent = next.recent.slice(start);
  const [startAt, startStep] = next.recent[0]!;

  const history = startAt - next.first[0];
  const typical = next.slowFrom !== null ? next.typical : history >= slowMs ? (startStep - next.first[1]) / (history / 1000) : null;
  const robust = typical !== null && typical > 0 && next.polls >= MIN_READINGS && next.advances / next.polls >= MIN_ADVANCE_SHARE;
  const recent = (step - startStep) / ((at - startAt) / 1000);
  if (!robust || recent * Math.max(1, options.slowFactor) >= typical) {
    next.slowFrom = null;
    next.typical = null;
    return { pace: next, slow: null };
  }
  next.slowFrom ??= [at, step];
  next.typical = typical;
  const lasted = at - next.slowFrom[0];
  if (lasted < slowMs) return { pace: next, slow: null };
  // Report the rate over the whole slow period, not only its last window.
  return { pace: next, slow: { recent: (step - next.slowFrom[1]) / (lasted / 1000), typical, minutes: Math.round(lasted / 60_000) } };
}

/** `1.20 steps/s`, `24.6 steps/min`, `3.1 steps/h`. */
export function formatRate(stepsPerSecond: number): string {
  if (stepsPerSecond >= 1) return `${stepsPerSecond.toFixed(2)} steps/s`;
  if (stepsPerSecond * 60 >= 1) return `${(stepsPerSecond * 60).toFixed(1)} steps/min`;
  return `${(stepsPerSecond * 3600).toFixed(1)} steps/h`;
}

/** The slow period in one phrase, for the event line. */
export function slowText(slow: Slow): string {
  const typical = `typical ${formatRate(slow.typical)}`;
  if (slow.recent <= 0) return `no step progress for ${slow.minutes} min (${typical})`;
  return `${formatRate(slow.recent)} for the last ${slow.minutes} min, ${typical} (${(slow.typical / slow.recent).toFixed(1)}x slower)`;
}
