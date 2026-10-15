---
name: health
description: Log and review the user's health data with `bb health` — sleep, bedtime, weight, food (kcal, protein, fat, carbs) and any metric they add — and manage dashboards and goals on the Health page. Use in the health diary thread, and whenever the user reports what they ate, slept or weighed, asks about their progress, or asks for a new health dashboard, metric or goal ("вес 78.6", "лёг в 00:40", "добавь дашборд воды", "как у меня с калориями").
---

# Health

The Health plugin keeps the user's health data over time. The **Health** page
in the sidebar has an Overview, one tab per dashboard, and the diary thread in
its right panel. Every `bb health` write updates the page at once.

- **Metric**: one tracked value (`weight`, `kcal`, `bedtime`). A metric
  combines a day's entries by its aggregation: `sum` for food and water,
  `last` for weight and sleep.
- **Dashboard**: a tab with one or more metrics. The first metric is the
  headline on the Overview.
- **Goal**: a target for a metric with a period (see below).
- **Entry**: one logged value for a metric and a day, with an optional note.

Default metrics: `sleep` (ч), `bedtime` (HH:MM), `weight` (кг), `kcal`,
`protein`, `fat`, `carbs` (г, summed per day). Run `bb health metric list`
for the current list.

## Log values

```sh
bb health log weight=78.6 sleep=7h30 bedtime=00:40
bb health log kcal=510 protein=50 fat=13 carbs=45 --note "обед: гречка с курицей (оценка)"
bb health log weight=79.1 --date yesterday          # also YYYY-MM-DD or -3
```

- Log several metrics in one call. Decimal commas are fine.
- Sleep and bedtime belong to the morning the night ends. A bedtime without
  `--date` dates itself: "00:40" or "23:30" said this morning is last night.
  Pass `--date` only for another night.
- Food without numbers: estimate kcal and grams of protein, fat and carbs
  yourself, log all four, and say it is an estimate in the note and the reply.
- The command prints the day's total for summed metrics and the status of
  the goals of the metrics you logged. Use it in a short reply.

## Fix entries

```sh
bb health entries --days 3            # ids, newest first
bb health edit e-ab12cd34 --value 78.4
bb health edit e-ab12cd34 --date yesterday
bb health delete e-ab12cd34 e-ef56gh78
```

## Read progress

```sh
bb health status                      # today's values and every goal
bb health status --dashboard nutrition
bb health history weight --days 90    # daily values
bb health goal list
```

## Dashboards and metrics

```sh
# New metric on its own new dashboard (a new tab):
bb health metric add water --name Вода --unit л --agg sum --dashboard water --icon 💧
# New metric on an existing dashboard:
bb health metric add fiber --name Клетчатка --unit г --agg sum --dashboard nutrition
# Dashboard for existing metrics, with a stacked chart:
bb health dashboard add body --title Тело --metrics weight,waist \
  --charts '[{"type":"line","metrics":["weight"]},{"type":"line","metrics":["waist"]}]'
bb health dashboard edit nutrition --position 1
bb health metric remove water --yes   # deletes its entries: ask the user first
```

- Metric ids are lowercase latin (`water`, `steps`); names are what the user
  sees (Russian is fine).
- `--kind time` is for clock times like bedtime (HH:MM across midnight).
- `--agg`: `sum` for amounts per day (food, water, steps), `last` for
  measurements (weight), `avg`/`min`/`max` when the user asks.
- `stacked` charts stack metrics with the same unit per day (БЖУ in grams).

## Goals

```sh
bb health goal set sleep '>=7.5' --period week-avg
bb health goal set bedtime '<=23:30' --period day
bb health goal set kcal '<=2200' --period day
bb health goal set weight 76 --period by-date --deadline 2026-12-01
bb health goal set protein '>=700' --period week-sum
bb health goal set kcal '<=2000' --period day --id g-ab12c   # change a goal
bb health goal remove g-ab12c
```

| Period | Meaning | Progress shows |
|---|---|---|
| `day` | every day's value meets the target | good days of the last 7 |
| `week-avg` | the average of the last 7 days with data meets it | the average |
| `week-sum` | the total from Monday to today meets it | total of the target |
| `by-date` | the value reaches the target by `--deadline` | share of the way from the start value, kg/week needed |

`by-date` takes the direction from the current value when the target has no
sign, and counts progress from the value when the goal is set (`--baseline`
to change it).

## Diary thread

`bb health diary` shows the diary thread. The Health page creates one ("no
project", personal workspace). `bb health diary --set here` makes the current
thread the diary. The diary thread gets the current metrics and today's date
in its instructions.
