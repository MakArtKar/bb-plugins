// Run the sources against the live sites and print what they return: npx tsx scripts/live.mts [source ...]
import { runSources } from "../src/sources/index";
import { defaultConfig, viewOf, lineOf, type Event } from "../src/model";
const config = defaultConfig();
config.trips = [{ id: "t1", city: "Paris", from: "2026-12-08", to: "2026-12-16", label: "NeurIPS", by: "user" }];
const now = new Date();
const only = process.argv.slice(2);
const result = await runSources({ now, home: config.home, trips: config.trips, only });
for (const [id, run] of Object.entries(result.runs)) console.log(id, JSON.stringify(run));

const views = result.events.map((e, i) => viewOf({ ...e, id: `e${i}`, state: "none", firstSeen: now.toISOString(), lastSeen: now.toISOString() } as Event, config, now));
const bySource: Record<string, number> = {}; const fits: Record<string, number> = {};
for (const v of views) { bySource[v.source] = (bySource[v.source] ?? 0) + 1; if (v.fits) fits[`${v.source}/${v.zone}`] = (fits[`${v.source}/${v.zone}`] ?? 0) + 1; }
console.log("total", views.length, bySource); console.log("fits", fits);
for (const source of Object.keys(bySource)) { console.log("==", source); for (const v of views.filter((x) => x.source === source).slice(0, 5)) console.log("  ", lineOf(v)); }
