# bb-plugin-health

Health tracking for bb: sleep, bedtime, weight, nutrition, and any metric you
add, over time, with goals. You write to a diary thread; the agent records the
values and the dashboards update at once.

- The **Health** page in the sidebar has an **Обзор** tab (a card per
  dashboard: the latest value, a 30-day sparkline, goal progress) and one tab
  per dashboard: the current values, goals with progress bars, charts with a
  period switch (7д, 30д, 90д, год, всё; ranges over 120 days show weekly
  averages), and the recent entries (hover a row to delete it).
- The page's right panel has a fixed **Дневник** tab with the diary thread.
  The first visit offers to create it in bb's personal project ("no
  project"); `bb health diary --set <thr_...>` uses another thread.
- Agents write with `bb health` (see
  [skills/health/SKILL.md](skills/health/SKILL.md)). The diary thread gets
  instructions with today's date and the current metrics: log every value,
  estimate kcal and macros for meals without numbers, reply briefly with the
  goal status.
- New dashboards, metrics and goals come from the diary too ("добавь дашборд
  воды, цель 2 л в день").

Default dashboards: Сон (`sleep`, ч), Отход ко сну (`bedtime`, HH:MM), Вес
(`weight`, кг), Питание (`kcal`, `protein`, `fat`, `carbs`, summed per day;
calories as bars and БЖУ as stacked bars). Default goals: sleep ≥ 7.5 h on
average over 7 days, bedtime not later than 23:30 every day.

## How it works

- Config (metrics, dashboards, goals, the diary thread id) is one kv row,
  `config`. Entries live in monthly kv rows, `entries:YYYY-MM`. All data stays
  in this plugin's storage on your bb server.
- Days are local calendar days of the bb server. A day's value combines its
  entries by the metric's aggregation (`sum`, `last`, `avg`, `min`, `max`).
- A clock-time metric (bedtime) stores minutes after 12:00 of the day before,
  so 23:30 and 00:40 belong to one night and average correctly. Its date is
  the morning the night ends, the same day as that night's sleep.
- Goals: `day` (every day, shown over the last 7), `week-avg` (average of the
  last 7 days with data), `week-sum` (Monday to today), `by-date` (reach a
  value by a deadline; behind when the pace since the goal was set is too slow,
  judged after the first week).
- The server publishes `health-changed` after every write; the page refetches.

## Development

```sh
npm install
npm test          # model: dates, bedtime across midnight, aggregation, goals
npm run typecheck
bb plugin build .
```
