// confs.tech — the open list of tech conferences (GitHub: tech-conferences/conference-data).
import { countryCode, EUROPE, fold, type RawEvent } from "../model";
import type { Source, SourceCtx } from "./types";

type Conf = { name: string; url: string; startDate: string; endDate?: string; city?: string; country?: string; online?: boolean; cfpUrl?: string; cfpEndDate?: string };

const TOPICS = ["data", "python", "general"];
const BASE = "https://raw.githubusercontent.com/tech-conferences/conference-data/main/conferences";

export const confs: Source = {
  id: "confs",
  title: "confs.tech",
  covers: "data, Python and general tech conferences in Europe and online, with CFP deadlines",
  async fetch(ctx: SourceCtx) {
    const year = ctx.now.getUTCFullYear();
    const found = new Map<string, RawEvent>();
    for (const y of [year, year + 1]) {
      for (const topic of TOPICS) {
        let list: Conf[];
        try {
          list = await ctx.json<Conf[]>(`${BASE}/${y}/${topic}.json`);
        } catch {
          continue; // A topic has no file for that year yet.
        }
        for (const conf of list) {
          if (!conf.name || !conf.startDate || !/^https?:\/\//.test(conf.url ?? "")) continue;
          if ((conf.endDate ?? conf.startDate) < ctx.today) continue;
          const online = Boolean(conf.online) && !conf.city;
          const country = countryCode(conf.country);
          if (!online && !(country && EUROPE.has(country))) continue;
          const key = `confs:${fold(conf.name).replace(/ /g, "-")}-${conf.startDate}`;
          found.set(key, {
            key,
            source: "confs",
            url: conf.url,
            title: conf.name.trim().slice(0, 240),
            start: conf.startDate,
            end: conf.endDate,
            city: online ? undefined : conf.city,
            country,
            online,
            tags: [topic],
            category: "conference",
            deadline: conf.cfpEndDate && conf.cfpEndDate >= ctx.today ? conf.cfpEndDate : undefined,
            deadlineLabel: conf.cfpEndDate && conf.cfpEndDate >= ctx.today ? "заявка на доклад (CFP)" : undefined,
          });
        }
      }
    }
    return [...found.values()];
  },
};
