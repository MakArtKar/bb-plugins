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
| Meetup | Bremen in general; AI and ML meetups in Bremen, Hamburg, Hannover | JSON inside the search page |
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
