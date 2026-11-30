import { describe, expect, it } from "vitest";
import {
  autoScore,
  buildDigest,
  calendarLink,
  daysOf,
  defaultConfig,
  fitsFeed,
  guessCategory,
  matches,
  placeOf,
  signature,
  tripConflict,
  tripOf,
  viewOf,
  zonedToInstant,
  type Event,
  type Trip,
} from "../src/model";
import { parseDeadlines } from "../src/sources/aideadlines";
import { parsePeriod } from "../src/sources/devpost";

const config = defaultConfig();
const paris: Trip = { id: "t1", city: "Paris", country: "FR", lat: 48.8566, lon: 2.3522, from: "2026-12-08", to: "2026-12-16", label: "NeurIPS", by: "user" };
const now = new Date("2026-11-30T20:00:00Z");

function event(patch: Partial<Event>): Event {
  return {
    id: "e1",
    key: "luma:evt-1",
    source: "luma",
    url: "https://luma.com/x",
    title: "Some meetup",
    start: "2026-12-04T16:00:00.000Z",
    online: false,
    state: "none",
    firstSeen: "2026-11-30T08:00:00.000Z",
    lastSeen: "2026-11-30T08:00:00.000Z",
    ...patch,
  };
}

describe("places", () => {
  it("puts cities into zones around Bremen", () => {
    expect(placeOf({ city: "Bremen", online: false }, config.home).zone).toBe("home");
    expect(placeOf({ city: "Hamburg", online: false }, config.home)).toMatchObject({ zone: "near", travel: "~1 ч поездом" });
    expect(placeOf({ city: "Oldenburg (Oldb)", online: false }, config.home)).toMatchObject({ zone: "near", travel: "~30 мин поездом" });
    expect(placeOf({ city: "Berlin", online: false }, config.home)).toMatchObject({ zone: "germany", travel: "~3 ч поездом" });
    expect(placeOf({ city: "Frankfurt am Main", online: false }, config.home).zone).toBe("germany");
    expect(placeOf({ city: "Paris", country: "FR", online: false }, config.home).zone).toBe("europe");
    expect(placeOf({ city: "Sydney", country: "AU", online: false }, config.home).zone).toBe("world");
    expect(placeOf({ city: "Berlin", online: true }, config.home).zone).toBe("online");
  });

  it("uses coordinates when the city is not in the table, and ignores 0,0", () => {
    expect(placeOf({ city: "Kirchlinteln", lat: 52.94, lon: 9.32, online: false }, config.home).zone).toBe("near");
    expect(placeOf({ city: "Hamburg", lat: 0, lon: 0, online: false }, config.home).zone).toBe("near");
    expect(placeOf({ city: "Nowhere", country: "DE", online: false }, config.home).zone).toBe("germany");
  });
});

describe("dates", () => {
  it("turns a venue's wall-clock time into an instant, in winter and in summer", () => {
    expect(zonedToInstant("2026-12-04T22:00", "Europe/Berlin")).toBe("2026-12-04T21:00:00.000Z");
    expect(zonedToInstant("2026-07-04T22:00", "Europe/Berlin")).toBe("2026-07-04T20:00:00.000Z");
    expect(zonedToInstant("2026-12-04T22:00", "Europe/London")).toBe("2026-12-04T22:00:00.000Z");
  });

  it("counts a night that ends the next morning as one day", () => {
    expect(daysOf({ start: "2026-12-05T22:00:00.000Z", end: "2026-12-06T04:00:00.000Z", tz: "Europe/Berlin" })).toEqual({ from: "2026-12-05", to: "2026-12-05" });
    expect(daysOf({ start: "2026-12-04", end: "2026-12-06" })).toEqual({ from: "2026-12-04", to: "2026-12-06" });
    // 23:30 UTC is already the next day in Berlin.
    expect(daysOf({ start: "2026-12-04T23:30:00.000Z", tz: "Europe/Berlin" }).from).toBe("2026-12-05");
  });
});

describe("trips", () => {
  it("finds events in the trip city during the trip", () => {
    expect(tripOf(event({ city: "Paris", country: "FR", start: "2026-12-10T18:00:00.000Z" }), [paris])?.id).toBe("t1");
    expect(tripOf(event({ city: "Saint-Ouen", lat: 48.91, lon: 2.33, start: "2026-12-10T18:00:00.000Z" }), [paris])?.id).toBe("t1");
    expect(tripOf(event({ city: "Paris", start: "2026-12-20T18:00:00.000Z" }), [paris])).toBeNull();
    expect(tripOf(event({ city: "Berlin", start: "2026-12-10T18:00:00.000Z" }), [paris])).toBeNull();
  });

  it("flags events elsewhere on trip days, but not online or month-long ones", () => {
    expect(tripConflict(event({ city: "Berlin", start: "2026-12-12T11:30:00.000Z" }), [paris])?.id).toBe("t1");
    expect(tripConflict(event({ city: "Berlin", start: "2026-12-04T11:30:00.000Z" }), [paris])).toBeNull();
    expect(tripConflict(event({ online: true, start: "2026-12-12T11:30:00.000Z" }), [paris])).toBeNull();
    expect(tripConflict(event({ city: "Berlin", start: "2026-11-20", end: "2027-01-10" }), [paris])).toBeNull();
  });
});

describe("scores and the feed rule", () => {
  it("guesses a category from the source and the title", () => {
    expect(guessCategory({ source: "luma", title: "LangChain x hackers&wizards Hackathon" })).toBe("hackathon");
    expect(guessCategory({ source: "ra", title: "SOUL ALLNIGHTER" })).toBe("party");
    expect(guessCategory({ source: "luma", title: "Music Bingo Holiday Edition" })).toBe("fun");
    expect(guessCategory({ source: "luma", title: "Настольные Игры" })).toBe("fun");
    expect(guessCategory({ source: "luma", title: "Something else" })).toBe("meetup");
    expect(guessCategory({ source: "web", title: "Something else", category: "music" })).toBe("music");
  });

  it("gives a default score before triage", () => {
    expect(autoScore({ source: "luma", title: "Candlelight YIN & YOGA NIDRA" })).toBe(0);
    expect(autoScore({ source: "luma", title: "Diffusion models reading group" })).toBe(3);
    expect(autoScore({ source: "luma", title: "Hamburg | Claude Code Build Day" })).toBe(2);
    expect(autoScore({ source: "ra", title: "Some night", category: "party" })).toBe(1);
    expect(autoScore({ source: "ra", title: "Some night", category: "party", tags: ["Techno", "popular"] })).toBe(2);
    expect(autoScore({ source: "aideadlines", title: "NeurIPS 2027" })).toBe(3);
    expect(autoScore({ source: "aideadlines", title: "CVPR 2027" })).toBe(2);
  });

  it("asks more of an event the farther it is", () => {
    expect(fitsFeed(1, "none", "near", false, "party")).toBe(true);
    expect(fitsFeed(1, "none", "germany", false, "meetup")).toBe(false);
    expect(fitsFeed(2, "none", "germany", false, "meetup")).toBe(true);
    expect(fitsFeed(2, "none", "europe", false, "meetup")).toBe(false);
    expect(fitsFeed(2, "none", "europe", false, "hackathon")).toBe(true);
    expect(fitsFeed(1, "none", "europe", true, "party")).toBe(true);
    expect(fitsFeed(3, "none", "world", false, "conference")).toBe(true);
    expect(fitsFeed(0, "none", "home", false, "meetup")).toBe(false);
    expect(fitsFeed(0, "saved", "world", false, "meetup")).toBe(true);
    expect(fitsFeed(3, "hidden", "home", false, "meetup")).toBe(false);
  });
});

describe("duplicates", () => {
  it("gives the same event from two sources one signature", () => {
    const a = signature({ title: "OUT OF ORDER × Twin Flames — R&B All Night Long", start: "2026-12-04T21:00:00.000Z", tz: "Europe/Berlin", city: "Hamburg", online: false });
    const b = signature({ title: "OUT OF ORDER x TWIN FLAMES", start: "2026-12-04T22:00:00.000Z", tz: "Europe/Berlin", city: "Hamburg", online: false });
    expect(a).toBe(b);
    expect(signature({ title: "OUT OF ORDER x TWIN FLAMES", start: "2026-12-11T22:00:00.000Z", city: "Hamburg", online: false })).not.toBe(a);
  });
});

describe("views, filters, digest", () => {
  const trips = { ...config, trips: [paris] };
  const hack = viewOf(event({ id: "h", title: "LangChain Hackathon", city: "Hamburg", score: 3, why: "хакатон по LLM-агентам", free: true, deadline: "2026-12-02", deadlineLabel: "регистрация" }), trips, now);
  const yoga = viewOf(event({ id: "y", key: "luma:y", title: "Yin Yoga", city: "Bremen" }), trips, now);
  const berlin = viewOf(event({ id: "b", key: "luma:b", title: "TU Berlin Machine Learning Hackathon", city: "Berlin", start: "2026-12-12T11:30:00.000Z" }), trips, now);

  it("computes the place, the day and the flags", () => {
    expect(hack).toMatchObject({ zone: "near", from: "2026-12-04", time: "17:00", fits: true, deadlineIn: 2, category: "hackathon", eff: 3, fresh: true });
    expect(yoga).toMatchObject({ zone: "home", fits: false, eff: 0 });
    expect(berlin).toMatchObject({ zone: "germany", conflictTripId: "t1", tripId: null });
  });

  it("filters by search, place, category and price", () => {
    const today = "2026-11-30";
    expect(matches(hack, {}, today)).toBe(true);
    expect(matches(yoga, {}, today)).toBe(false);
    expect(matches(yoga, { all: true }, today)).toBe(true);
    expect(matches(hack, { search: "langchain hamburg" }, today)).toBe(true);
    expect(matches(hack, { search: "berlin" }, today)).toBe(false);
    expect(matches(hack, { zone: "near", category: "hackathon", freeOnly: true }, today)).toBe(true);
    expect(matches(hack, { zone: "home" }, today)).toBe(false);
    expect(matches(berlin, { freeOnly: true }, today)).toBe(false);
  });

  it("announces a top new event and a near deadline once", () => {
    const digest = buildDigest([hack, yoga, berlin], now);
    expect(digest.newIds).toEqual(["h"]);
    expect(digest.deadlineIds).toEqual(["h"]);
    expect(digest.text).toContain("Новые события для тебя");
    expect(digest.text).toContain("через 2 дн.");
    // A deadline of an event the agent did not rate as a top pick stays out of Telegram.
    expect(buildDigest([{ ...hack, score: 2, eff: 2 }], now).deadlineIds).toEqual([]);
    expect(buildDigest([{ ...hack, score: 2, eff: 2, state: "saved" }], now).deadlineIds).toEqual(["h"]);
    const again = buildDigest([{ ...hack, digestedAt: "x", remindedAt: "x" }, yoga, berlin], now);
    expect(again.text).toBe("");
  });

  it("adds weekend picks on Thursdays", () => {
    const thursday = new Date("2026-12-03T08:00:00Z");
    const view = viewOf(event({ id: "h", title: "LangChain Hackathon", city: "Hamburg", score: 2, digestedAt: "x" }), config, thursday);
    expect(buildDigest([view], thursday).text).toContain("На выходные");
    expect(buildDigest([view], new Date("2026-12-02T08:00:00Z")).text).toBe("");
  });

  it("builds a Google Calendar link", () => {
    const link = new URL(calendarLink(hack));
    expect(link.searchParams.get("dates")).toBe("20261204T160000Z/20261204T180000Z");
    expect(link.searchParams.get("text")).toBe("LangChain Hackathon");
    const allDay = viewOf(event({ start: "2027-03-06", end: "2027-03-08" }), config, now);
    expect(new URL(calendarLink(allDay)).searchParams.get("dates")).toBe("20270306/20270309");
  });
});

describe("source parsers", () => {
  it("reads Devpost periods", () => {
    expect(parsePeriod("Nov 29 - Dec 06, 2026")).toEqual({ start: "2026-11-29", end: "2026-12-06" });
    expect(parsePeriod("Nov 26 - 30, 2026")).toEqual({ start: "2026-11-26", end: "2026-11-30" });
    expect(parsePeriod("Dec 20, 2026")).toEqual({ start: "2026-12-20", end: "2026-12-20" });
    expect(parsePeriod("Dec 28, 2026 - Jan 03, 2027")).toEqual({ start: "2026-12-28", end: "2027-01-03" });
    expect(parsePeriod("Dec 28 - Jan 03, 2027")).toEqual({ start: "2026-12-28", end: "2027-01-03" });
    expect(parsePeriod("soon")).toBeNull();
  });

  it("reads conference deadlines and takes the next one an author acts on", () => {
    const yaml = `
- title: ICML
  year: 2027
  id: icml27
  link: https://icml.cc/
  start: 2027-07-06
  end: 2027-07-11
  city: Vienna
  country: Austria
  deadlines:
  - type: abstract
    label: Abstract Submission
    date: '2027-01-23 23:59:59'
  - type: paper
    label: Paper Submission
    date: '2027-01-28 23:59:59'
  - type: notification
    label: Author Notification
    date: '2026-12-01 23:59:59'
- title: OLD
  year: 2025
  id: old25
  link: https://old.example/
  start: 2025-07-06
  end: 2025-07-11
`;
    const events = parseDeadlines(yaml, "2026-11-30");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ key: "aideadlines:icml27", title: "ICML 2027", start: "2027-07-06", country: "AT", deadline: "2027-01-23", deadlineLabel: "Abstract Submission" });
  });
});
