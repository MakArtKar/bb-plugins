# bb-plugin-events

A feed of events worth going to: hackathons, conferences and schools,
meetups, career evenings, parties, concerts, stand-up, culture and sport.
Near home, in the rest of Germany and Europe when the event is worth a trip,
and in the cities of your trips.

## Parts

| Part | File | What it does |
|---|---|---|
| Model | `src/model.ts` | Events, trips, the interest profile; zones around home; default scores; the feed rule; duplicates; the Telegram digest. Pure functions, covered by `test/model.test.ts`. |
| Sources | `src/sources/*.ts` | One file per site. Each returns the events it sees now. |
| Server | `server.ts` | Storage (SQLite, one row per event), the `bb events` CLI, RPC for the page, the registration thread. |
| Page | `app.tsx` | The Events page: feed, saved, deadlines, trips, settings. |
| Skill | `skills/events/SKILL.md` | The daily routine and the triage rules for agents. |

## Sources

| Source | Covers | How |
|---|---|---|
| Luma | Everything near home and in trip cities; AI events in big German cities; hackathons in European hubs | `api.lu.ma/discover/get-paginated-events` |
| Meetup | Bremen in general; AI and ML meetups in Bremen, Hamburg, Hannover; online meetups on the user's topics | JSON inside the search page |
| Devpost | In-person hackathons in Europe; the largest online ML/AI hackathons | `devpost.com/api/hackathons` |
| MLH | Student hackathons in Europe and online | JSON inside the season page |
| Resident Advisor | Club nights at home, in Hamburg and in trip cities | `ra.co/graphql` |
| confs.tech | Data, Python and general tech conferences in Europe, with CFP dates | JSON files on GitHub |
| AI deadlines | Dates and paper deadlines of the main ML conferences | YAML files on GitHub (`huggingface/ai-deadlines`) |
| Web search | Concerts, festivals, schools, city listings, Partiful | The agent, with `bb events add` |

Eventbrite, Rausgegangen, bremen.de, Bandsintown and Songkick refuse scripts,
so the agent searches the web for what they hold.

To add a source, write `src/sources/<name>.ts` that exports a `Source` and add
it to `SOURCES` in `src/sources/index.ts`.

## Duplicates

One real event often has several pages. After every fetch `foldDuplicates`
(`src/model.ts`) folds them into one event:

- a page that names the other page is the same event (a Meetup text with a
  Luma link; the Meetup source also reads that Luma event, so it is there);
- otherwise both must be on the same day, in the same city, within 45
  minutes, with titles that share at least 60% of their words (85% for two
  listings of one source).

The page of the source that comes first in this order stays the main link:
Luma, Devpost, MLH, Resident Advisor, Meetup, confs.tech, AI deadlines, web.
The other pages stay as extra links on the card, and the kept event takes
what only they knew (venue, text, the user's decision, the score).
`bb events merge` folds what the rules miss.

## Descriptions

A card shows a short text under the title. It is, in this order: the
agent's own one or two sentences (`about`, written at triage), the source's
text cut to 240 characters, or the genres and the club for a club night.
The Luma list has no texts, so the Luma source opens up to 110 event pages a
run for events that lack one. The "Описания" switch on the page hides them.

## Links

Event links are `UrlLink`s of the SDK. bb opens them in its own Browser tab
beside the page when "Open links in the in-app browser" is on in bb's
settings (desktop app), and in the system browser otherwise.

## Registrations made by hand

The user often registers for an event on the site itself. Luma shows a
signed-in user the list of their upcoming events, so one request answers "am
I registered" for all of them. `skills/events/scripts/luma-registrations.py`
opens an automation tab in the bb desktop browser of the user's computer
(where Luma is signed in), reads that list from inside the page, closes the
tab and calls `bb events reg-sync --site luma`:

- a registered event becomes "going", a pending or waitlisted one "saved",
  and the card shows the status instead of the "Зарегистрируй меня" button;
- an event the feed did not have is added;
- a status from an earlier sync that is no longer in the list is cleared.

The script only reads and needs that computer to be on; otherwise it says so
and exits 0. The daily routine runs it: `python3 "$(bb events script-path
luma-registrations)"`. Meetup and Devpost are not checked.

## Online events

Luma's catalogue lists no online events, so they come from Meetup (three
online searches on the user's topics), Devpost and MLH (online hackathons),
confs.tech (online conferences) and the agent's web search. `bb events add
--url https://luma.com/<slug>` reads a Luma page from its address alone. An
online event shows Berlin time and needs a score of 2 to be in the feed.

## Followed calendars

`bb events calendar add <event id | luma.com address | cal-… id>`, the
"Следить за организатором" button of an open card, and the form in Settings
add a Luma calendar to the config (at most 40). The Luma source then reads
`api.lu.ma/calendar/get-items` for each (one request, 25 calendars a run) and
keeps the events in Europe and the online ones, tagged `followed`. Such an
event gets a default score of 2, so it reaches triage wherever it is.

## The feed rule

The farther the event, the higher the score it needs (`fitsFeed` in
`src/model.ts`):

| Where | Shown from score |
|---|---|
| Home, up to about 2 hours away, a trip city during the trip | 1 |
| The rest of Germany, online | 2 |
| Elsewhere in Europe | 3, or 2 for hackathons and conferences |
| Beyond Europe | 3 |

Saved and "going" events always show. "Показать всё" on the page and `--all`
in the CLI switch the rule off.

## Setup

```sh
npm install
bb plugin build .
bb plugin install . --yes
bb thread-groups nav set events/events daily   # show the page in the Daily group only
bb events trip add --city Paris --from 2026-12-08 --to 2026-12-16 --label NeurIPS
bb events fetch
```

The daily automation is an agent that follows `skills/events/SKILL.md`:

```sh
bb automation create --project <daily project id> --name "Events: ежедневный поиск" \
  --cron "0 8 * * *" --timezone Europe/Berlin --provider claude-code --model claude-sonnet-5-5 \
  --prompt "Run the daily routine of the events skill. ..."
```

Settings (Settings → Installed plugins → Events): the project for registration
threads, and the registration rules that go into the thread's prompt.

## Development

```sh
npm test            # model and parser tests
npm run typecheck
npx tsx scripts/live.mts [source ...]   # run the sources against the live sites, print what they return
```
