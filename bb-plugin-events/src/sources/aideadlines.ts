// ML conference dates and paper deadlines (GitHub: huggingface/ai-deadlines).
import { parse } from "yaml";
import { countryCode, type RawEvent } from "../model";
import { clip, type Source, type SourceCtx } from "./types";

const VENUES = ["neurips", "icml", "iclr", "aistats", "colm", "colt", "acl", "emnlp", "naacl", "cvpr", "eccv", "iccv", "aaai", "ijcai", "kdd", "ecml_pkdd"];
const BASE = "https://raw.githubusercontent.com/huggingface/ai-deadlines/main/src/data/conferences";
/** The deadlines an author acts on. */
const AUTHOR = /abstract|paper|submission|registration/i;

type Entry = {
  title?: string;
  year?: number;
  id?: string;
  full_name?: string;
  link?: string;
  start?: unknown;
  end?: unknown;
  city?: string;
  country?: string;
  venue?: string;
  tags?: string[];
  deadline?: unknown;
  deadlines?: Array<{ type?: string; label?: string; date?: unknown }>;
};

const day = (value: unknown): string | undefined => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const match = /^\d{4}-\d{2}-\d{2}/.exec(String(value ?? ""));
  return match?.[0];
};

export function parseDeadlines(yamlText: string, today: string): RawEvent[] {
  const entries = parse(yamlText) as Entry[] | null;
  const out: RawEvent[] = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const start = day(entry.start);
    const end = day(entry.end) ?? start;
    if (!entry.title || !entry.id || !start || !end || !/^https?:\/\//.test(entry.link ?? "")) continue;
    const dated = [...(entry.deadlines ?? []), ...(entry.deadline ? [{ type: "paper", label: "Paper Submission", date: entry.deadline }] : [])]
      .map((item) => ({ label: item.label ?? item.type ?? "deadline", type: item.type ?? "", date: day(item.date) }))
      .filter((item): item is { label: string; type: string; date: string } => Boolean(item.date) && item.date! >= today && AUTHOR.test(`${item.type} ${item.label}`))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (end < today && dated.length === 0) continue;
    const next = dated[0];
    out.push({
      key: `aideadlines:${entry.id}`,
      source: "aideadlines",
      url: entry.link!,
      title: `${entry.title} ${entry.year ?? start.slice(0, 4)}`.slice(0, 240),
      start,
      end,
      city: entry.city,
      country: countryCode(entry.country),
      venue: clip(entry.venue, 160),
      online: false,
      description: clip(entry.full_name, 300),
      tags: (entry.tags ?? []).map((tag) => String(tag).slice(0, 40)).slice(0, 6),
      category: "conference",
      deadline: next?.date,
      deadlineLabel: next ? clip(next.label, 60) : undefined,
    });
  }
  return out;
}

export const aideadlines: Source = {
  id: "aideadlines",
  title: "AI deadlines",
  covers: "dates and paper deadlines of the main ML conferences, anywhere in the world",
  async fetch(ctx: SourceCtx) {
    const out: RawEvent[] = [];
    let missed = 0;
    for (const venue of VENUES) {
      try {
        out.push(...parseDeadlines(await ctx.text(`${BASE}/${venue}.yml`), ctx.today));
      } catch {
        missed++;
      }
    }
    if (missed) ctx.note(`${missed} of ${VENUES.length} conference files not read`);
    if (missed === VENUES.length) throw new Error("no conference file could be read");
    return out;
  },
};
