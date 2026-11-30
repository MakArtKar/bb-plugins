---
name: events
description: Keep the user's Events feed with `bb events` — fetch events from Luma, Meetup, Devpost and other sources, score them against the interest profile, add finds from the web, manage trips and deadlines, record registrations. Use in the daily events automation, when the user asks to find events, hackathons, conferences, schools, parties, concerts or "куда сходить", when the user tells about a trip ("еду в Париж 8–16 декабря"), and when the user asks to register for an event.
---

# Events

The Events page shows a feed of events worth going to. You keep it current
with `bb events`. Every command has `--help` and `--json`.

- **Sources** bring events in without a model: `bb events fetch`.
- **Triage** gives each new event a score 0–3, a category, one line "why"
  and a short description ("about").
- **Duplicates** fold into one event by themselves: a page that names
  another page (a Meetup text with a Luma link), or the same day, city, time
  and title. The Luma page stays the main link.
- **The feed rule** decides what shows: the farther the event, the higher the
  score it needs. Near home and in a trip city a score of 1 is enough; the
  rest of Germany and online need 2; elsewhere in Europe only hackathons and
  conferences with 2, or anything with 3; beyond Europe only 3.
- **Trips** are a city and dates. Events there get their own block; events
  elsewhere on those days get an "overlaps a trip" mark.
- **Deadlines** (register, apply, submit) show on their own tab. The morning
  Telegram digest reminds once, three days before, for saved events and for
  events you scored 3.

## Daily routine

Run these steps in order. The user is not there: do not ask questions.

1. `bb events fetch`. If a source failed, go on; name it in your last message.
2. Sync the trips (see "Trips").
3. `bb events profile show`. Read the profile and what the user saved and hid.
4. `bb events triage` prints up to 40 events. Read them and rate them with
   one `bb events rate` call. Repeat while events wait, at most 8 rounds.
5. Search the web for today's topic (see "Web search") and add what you find.
6. Once a week (Monday): if the user saved or hid at least 5 events since the
   notes were written, rewrite the notes in 3–6 lines with
   `bb events profile set --notes "..."`. Write patterns ("skips paid club
   nights", "likes VC evenings for researchers"), not single events.
7. Answer in Russian in 3–6 lines: how many new events, the top three with
   links, deadlines within a week, sources that failed.

Do not send Telegram messages yourself: the morning digest calls
`bb events digest`.

## Triage

Score against the profile, not against the event's quality in general.

Triage is your judgement of each event, one by one. Do not write a script, a
loop or a keyword rule that produces ratings: the plugin already gives every
event a keyword-based default score, and your work is the part a rule cannot
do. The command refuses more than 40 ratings a call, a score of 1–3 without
its own reason and description, and a text repeated for several events.

| Score | Meaning | Examples for this user |
|---|---|---|
| 3 | Do not miss | An ML hackathon within 2 hours; a research mixer of an LLM lab in a trip city; a summer school on generative models with open applications |
| 2 | Good | An AI meetup with real talks in Hamburg; a tech conference in Germany; a well-known concert or a popular club night nearby |
| 1 | Maybe | A general networking evening; a small local party; a quiz |
| 0 | Hide | Yoga, rituals, kids, women-only, sales webinars, crypto shilling, internal company events, events for a profession the user does not have |

- Distance is not your concern: the feed rule handles it. Score a great
  hackathon in Lisbon 3; the page shows it as "worth a trip".
- Fix the category when the guess is wrong: `career`, `hackathon`,
  `conference` (also schools and workshops), `meetup`, `party`, `music`
  (concerts, festivals), `fun` (stand-up, quizzes, board games), `culture`,
  `sport`, `other`.
- "Why" is one short line in Russian that says what the user gets, for
  example `хакатон по LLM-агентам в часе езды`. Not a retelling of the title.
- "About" is one or two sentences in Russian that say what the event is: the
  format, the topic, who runs it, what happens there. The page shows it under
  every card. Take it from the text in the triage line or from the event's
  page. Do not invent details. When the source gives no text, open the page;
  if that tells nothing either, say what the title and the host tell.
- When the title is not enough, open the event's page. Do it for at most 10
  events per run.
- When two events in the list are one real event that the plugin did not
  fold, fold them: `bb events merge <keep-id> <duplicate-id>`. Keep the Luma
  page when there is one.
- When you learn a deadline (applications close, early tickets end), set it:
  `bb events edit <id> --deadline 2027-01-15 --deadline-label "заявка"`.

```sh
bb events rate \
  'e4k2p9=3|hackathon|хакатон по LLM-агентам в часе езды|Вечер LangChain и hackers&wizards: команды по 3–4 человека собирают агента с нуля и показывают его жюри.' \
  'e77a1=0' \
  'e9x2c=2||митап с докладами про inference|Два доклада инженеров AWS про агентов в продакшене и MicroVM, потом нетворкинг.'
```

The fields are `<id>=<score>|<category>|<why>|<about>`.

An empty category keeps the guess. A score of 0 needs no reason. To score
again after the profile changed: `bb events retriage <id>...` or `--all`.

## Web search

The sources cannot read some sites (Eventbrite, Rausgegangen, bremen.de,
Bandsintown, Songkick block scripts; Partiful has no public catalogue for
Germany). Search the web for those, one topic a day, at most 4 searches and
8 added events a day.

| Day | Topic |
|---|---|
| Mon | In-person hackathons in Germany and Europe in the next 3 months: lablab.ai, taikai.network, hackathon.com, Junction, {Tech: Europe}, university hackathons (hackaTUM, TUM.ai Makeathon, HackZurich, START Hack) |
| Tue | ML summer and winter schools, workshops and PhD events in Europe with open applications (ELLIS, MLSS, OxML, EEML, M2L, Nordic Probabilistic AI School), travel grants and volunteer calls of ML conferences |
| Wed | Bremen in the next 2 weeks: concerts, city festivals, markets, exhibitions, talks at the universities (Constructor University, Uni Bremen), BREMEN.AI and Digital Hub events |
| Thu | Hamburg and Bremen this weekend: concerts, parties, stand-up, exhibitions; Partiful links (`site:partiful.com`) |
| Fri | Russian-speaking stand-up and concerts in Germany (kontramarka.de and similar), quizzes and board-game evenings in Bremen and Hamburg |
| Sat | Big concerts and festivals in Germany and nearby countries in the next 6 months; note the day ticket sales start or prices rise as a deadline |
| Sun | Career: open days and recruiting evenings of AI labs and companies, PhD career fairs, startup and VC evenings for researchers in Hamburg and Berlin |

Add only events you checked on their own page: the date, the city, the price.
Skip an event when one of them is unclear. Past events and events already in
the feed are refused or merged by the command.

```sh
bb events add --title "Nordic Probabilistic AI School 2027" --url https://probabilistic.ai/ \
  --start 2027-06-14 --end 2027-06-18 --city Copenhagen --country DK --category conference \
  --price "от 300 €" --deadline 2027-03-01 --deadline-label "заявка" \
  --score 3 --why "летняя школа по генеративным моделям, заявки открыты" \
  --about "Пять дней лекций и практики по вероятностному ML для аспирантов; отбор по заявкам."
```

`--start` is `YYYY-MM-DD` for an all-day event or `YYYY-MM-DDTHH:MM` in the
venue's local time (`--tz` for a zone other than Europe/Berlin). Pass
`--online` for online events and `--free` for free ones.

## Trips

Trips come from the memory of the `daily` project (notes about trips, tickets
and conferences) and from the user's profile (the about-me skill, "upcoming
trips"). A trip counts when the user plans it with dates, also before tickets
are bought.

1. `bb events trip list`.
2. Add each planned trip that is missing and not over:
   `bb events trip add --city Paris --from 2026-12-08 --to 2026-12-16 --label NeurIPS`.
3. Remove a trip only when a note says it is cancelled:
   `bb events trip remove <id>`. Do not touch trips the user added on the page.
4. After a new trip, run `bb events fetch` again: Luma and Resident Advisor
   then search that city for the trip's days.

For a city the plugin does not know, pass `--country`, `--lat` and `--lon`.

## Registration

The page has a "Зарегистрируй меня" button. It starts a thread with the
event and the user's rules. When you work in such a thread, or the user asks
you to register:

- Follow the rules in the thread's first message. Nothing is paid without the
  user's "да".
- Record the result: `bb events reg <id> --status registered|pending|waitlist|declined --note "..."`.
- When the registration went through, also `bb events mark going <id>`.

## Commands

| Command | Effect |
|---|---|
| `fetch [--source a,b]` | Read the sources now; prints what each found. |
| `sources` | The sources, what each covers, how the last run went. |
| `triage [--limit N]` | Events that wait for a score, most relevant first. |
| `rate '<id>=<score>\|<category>\|<why>\|<about>' ...` | Score up to 40 events you have read. |
| `merge <keep-id> <duplicate-id>...` | Fold duplicates the plugin missed. |
| `dedupe` | Find and fold duplicates now; every fetch does it too. |
| `retriage <id>... \| --all` | Clear scores so that events wait for triage again. |
| `list [--zone ..] [--category ..] [--search ..] [--new] [--all] [--days N]` | The feed as the page shows it. |
| `show <id>` | One event in full. |
| `add --title --url --start ...` | Add an event found on the web. |
| `edit <id> [...]` | Change fields, score, category, deadline. |
| `mark saved\|going\|hidden\|none <id>...` | The user's decision. |
| `reg <id> --status ...` | How a registration went. |
| `remove <id>...` | Delete events (a source may bring them back; prefer `mark hidden`). |
| `trip list\|add\|remove` | Trips. |
| `profile show\|set` | The interest profile and the user's saves and hides. |
| `digest [--mark]` | Text for Telegram; empty when there is nothing to say. |
| `status` | Counts. |

Zones for `--zone`: `home`, `near` (up to about 2 hours), `germany`,
`europe`, `world`, `online`, `trip`.
