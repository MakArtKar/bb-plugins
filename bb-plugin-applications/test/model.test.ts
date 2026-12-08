import { readFileSync, existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseGoogleJobs } from "../src/careers";
import { toGoogleEvent } from "../src/google";
import {
  applicationSchema,
  buildDigest,
  daysBetween,
  folderFor,
  followUpsDue,
  funnelOf,
  matches,
  newId,
  planFor,
  referralCounts,
  titleMatches,
  viewOf,
  type Application,
  type Opening,
} from "../src/model";
import { repliesSince } from "../src/telegram";
import { formatComments } from "../src/comments";

const stamp = "2026-12-01T10:00:00.000Z";

function app(patch: Partial<Application> = {}): Application {
  return applicationSchema.parse({
    id: "google-student-researcher",
    company: "Google",
    role: "Student Researcher",
    kind: "student-researcher",
    stage: "preparing",
    folder: "applications/2026-12_google-student-researcher",
    createdAt: stamp,
    updatedAt: stamp,
    ...patch,
  });
}

describe("ids and folders", () => {
  it("makes a readable id and avoids taken ones", () => {
    expect(newId("Apple MLR", "Research Intern (Paris)", () => false)).toBe("apple-mlr-research-intern-paris");
    const taken = new Set(["google-student-researcher"]);
    expect(newId("Google", "Student Researcher", (id) => taken.has(id))).toBe("google-student-researcher-2");
    expect(folderFor("x-y", "2026-12-08")).toBe("applications/2026-12_x-y");
    expect(newId("Apple MLR", "Internship - Machine Learning Research (Paris)", () => false)).toBe("apple-mlr-internship-machine-learning");
  });
});

describe("plan", () => {
  it("is a DAG whose deps exist and puts the deadline on submit", () => {
    const plan = planFor(app({ deadline: "2026-12-10" }));
    const ids = new Set(plan.nodes.map((node) => node.id));
    for (const node of plan.nodes) for (const dep of node.after ?? []) expect(ids.has(dep)).toBe(true);
    expect(plan.nodes.find((node) => node.id === "submit")?.due).toBe("2026-12-10");
    expect(plan.nodes.filter((node) => node.owner === "user").map((node) => node.id)).toEqual(["outreach", "review", "submit", "interview"]);
  });
});

describe("referrals", () => {
  const contacts = [
    { id: "c1", name: "Louis", channel: "telegram", status: "sent", sentAt: "2026-12-01T09:00:00Z", updatedAt: stamp },
    { id: "c2", name: "Pierre", channel: "email", status: "referred", updatedAt: stamp },
    { id: "c3", name: "Irina", channel: "linkedin", status: "todo", updatedAt: stamp },
    { id: "c4", name: "Anna", channel: "telegram", status: "sent", sentAt: "2026-12-06T09:00:00Z", followUpAt: "2026-12-12", updatedAt: stamp },
  ] as const;
  it("counts", () => {
    expect(referralCounts(app({ contacts: [...contacts] }))).toEqual({ total: 4, sent: 3, replied: 1, referred: 1 });
  });
  it("finds follow-ups by days or by date", () => {
    const due = followUpsDue(app({ contacts: [...contacts] }), "2026-12-08", 5).map((contact) => contact.id);
    expect(due).toEqual(["c1"]);
    expect(followUpsDue(app({ contacts: [...contacts] }), "2026-12-12", 5).map((contact) => contact.id)).toEqual(["c1", "c4"]);
  });
});

describe("views and filters", () => {
  it("days left only while the deadline matters", () => {
    expect(viewOf(app({ deadline: "2026-12-10" }), "2026-12-08", 5).daysLeft).toBe(2);
    expect(viewOf(app({ deadline: "2026-12-10", stage: "submitted" }), "2026-12-08", 5).daysLeft).toBeNull();
  });
  it("filters by stage, deadline window and words", () => {
    const view = viewOf(app({ deadline: "2026-12-10" }), "2026-12-08", 5);
    expect(matches(view, { deadlineDays: 7 })).toBe(true);
    expect(matches(view, { deadlineDays: 1 })).toBe(false);
    expect(matches(view, { stages: ["submitted"] })).toBe(false);
    expect(matches(view, { search: "google student" })).toBe(true);
    expect(matches(view, { search: "apple" })).toBe(false);
  });
  it("counts days across a DST change", () => {
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
  });
});

describe("funnel", () => {
  it("counts reached steps; a rejection after an interview keeps the interview", () => {
    const funnel = funnelOf([
      app({ id: "a", stage: "preparing" }),
      app({ id: "b", stage: "submitted" }),
      app({ id: "c", stage: "offer" }),
      app({ id: "d", stage: "rejected", stageHistory: [{ stage: "submitted", at: stamp }, { stage: "interview", at: stamp }, { stage: "rejected", at: stamp }] }),
    ]);
    expect(funnel.steps.map((step) => step.count)).toEqual([4, 3, 2, 1]);
    expect(funnel.rejected).toBe(1);
    expect(funnel.open).toBe(2);
  });
});

describe("digest", () => {
  const now = new Date("2026-12-08T08:00:00Z");
  it("is empty when there is nothing to say", () => {
    expect(buildDigest([app({ updatedAt: "2026-12-08T07:00:00Z" })], [], now, { followUpDays: 5, staleDays: 4 }).empty).toBe(true);
  });
  it("lists dates, deadlines, follow-ups, stalled applications and new openings", () => {
    const opening: Opening = { key: "google:student researcher|1", source: "google", company: "Google", title: "Student Researcher, PhD", url: "https://x", firstSeen: stamp, lastSeen: stamp, state: "new" };
    const digest = buildDigest(
      [
        app({
          deadline: "2026-12-10",
          updatedAt: "2026-12-01T10:00:00Z",
          contacts: [{ id: "c1", name: "Louis", channel: "telegram", status: "sent", sentAt: "2026-12-01T09:00:00Z", updatedAt: stamp }],
          dates: [{ id: "d1", kind: "interview", title: "Tech screen", start: "2026-12-09T13:00:00Z" }],
        }),
      ],
      [opening, { ...opening, key: "old", digestedAt: stamp }],
      now,
      { followUpDays: 5, staleDays: 4 },
    );
    expect(digest.text).toContain("Tech screen");
    expect(digest.text).toContain("через 2 дня");
    expect(digest.text).toContain("Louis");
    expect(digest.text).toContain("Стоят на месте");
    expect(digest.text).toContain("Student Researcher, PhD");
    expect(digest.openingKeys).toEqual(["google:student researcher|1"]);
    expect(digest.deadlineIds).toEqual(["google-student-researcher"]);
  });
});

describe("openings", () => {
  it("keeps titles with a keyword and drops excluded ones", () => {
    const config = { keywords: ["intern", "student researcher"], exclude: ["recruit", "hardware"], topics: ["research", "researcher", "machine learning", "ml"] };
    expect(titleMatches("Research Intern, Diffusion", config)).toBe(true);
    expect(titleMatches("Internship -  Machine Learning Research (generative models)", config)).toBe(true);
    expect(titleMatches("Student Researcher, PhD, Winter-Summer 2027", config)).toBe(true);
    expect(titleMatches("University Recruiting Intern, Research", config)).toBe(false);
    expect(titleMatches("Hardware Engineering Intern, ML", config)).toBe(false);
    expect(titleMatches("Applied AI Engineer, International", config)).toBe(false);
    expect(titleMatches("Software Engineering Intern, Summer 2027", config)).toBe(false);
    expect(titleMatches("Staff Engineer", config)).toBe(false);
  });
  it("parses the Google careers page", () => {
    const sample = "/tmp/g.html";
    if (!existsSync(sample)) return;
    const jobs = parseGoogleJobs(readFileSync(sample, "utf8"));
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs[0]!.url).toMatch(/^https:\/\/www\.google\.com\/about\/careers\/applications\/jobs\/results\/\d+-/);
  });
});

describe("telegram", () => {
  it("counts only the other person's messages after the time", () => {
    const history = {
      chat_id: 1,
      chat: "Louis Béthune",
      type: "private",
      messages: [
        { id: 1, date: "2026-12-01T09:00:00Z", from: "Artem Makoian", text: "Hi Louis" },
        { id: 2, date: "2026-11-30T09:00:00Z", from: "Louis Béthune", text: "old" },
        { id: 3, date: "2026-12-02T09:00:00Z", from: "Louis Béthune", text: "Sure, send me your CV" },
      ],
    };
    expect(repliesSince(history, "2026-12-01T09:00:00Z").map((message) => message.id)).toEqual([3]);
  });
});

describe("calendar", () => {
  it("makes all-day events end the next day", () => {
    const event = toGoogleEvent({ title: "Deadline", start: "2026-12-10" }) as { start: { date: string }; end: { date: string } };
    expect(event.start.date).toBe("2026-12-10");
    expect(event.end.date).toBe("2026-12-11");
  });
});

describe("markdown comments", () => {
  it("quotes every line and keeps the PDF comment shape", () => {
    expect(formatComments("a/b.md", [{ id: "1", quote: "line one\nline two", body: " shorter " }])).toBe("Markdown comment on `a/b.md`:\n> line one\n> line two\nshorter");
  });
});
