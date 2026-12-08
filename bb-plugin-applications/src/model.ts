// Applications: the data model and the pure functions over it.
//
// An application is one job, internship or PhD position the user applies to.
// It has a stage (idea → preparing → submitted → interview → offer, or
// rejected / withdrawn), a deadline, a folder in the docs repository, one bb
// thread that does the work, one workflow (bb-plugin-workflow-graph) with the
// plan, the people asked for a referral, and dates (interviews, calls).
//
// Openings are postings that the career-page watch found; one click turns an
// opening into an application.
//
// Everything here is pure: server.ts owns storage and side effects, app.tsx
// renders. Tests: test/model.test.ts.
import { z } from "zod";

export const TZ = "Europe/Berlin";

// --- vocabularies -------------------------------------------------------------

export const STAGES = ["idea", "preparing", "submitted", "interview", "offer", "rejected", "withdrawn"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABEL: Record<Stage, string> = {
  idea: "Идея",
  preparing: "Готовлю",
  submitted: "Подано",
  interview: "Интервью",
  offer: "Оффер",
  rejected: "Отказ",
  withdrawn: "Отозвано",
};
/** Stages in which the application still needs attention. */
export const OPEN_STAGES: ReadonlySet<Stage> = new Set(["idea", "preparing", "submitted", "interview"]);

export const KINDS = ["internship", "student-researcher", "full-time", "phd", "postdoc", "other"] as const;
export type Kind = (typeof KINDS)[number];
export const KIND_LABEL: Record<Kind, string> = {
  internship: "Стажировка",
  "student-researcher": "Student researcher",
  "full-time": "Full-time",
  phd: "PhD",
  postdoc: "Postdoc",
  other: "Другое",
};

export const CHANNELS = ["telegram", "email", "linkedin", "other"] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_LABEL: Record<Channel, string> = { telegram: "Telegram", email: "Email", linkedin: "LinkedIn", other: "Другое" };

export const CONTACT_STATUSES = ["todo", "draft", "sent", "replied", "referred", "declined", "silent"] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];
export const CONTACT_STATUS_LABEL: Record<ContactStatus, string> = {
  todo: "Написать",
  draft: "Черновик",
  sent: "Отправлено",
  replied: "Ответил",
  referred: "Дал реферал",
  declined: "Отказал",
  silent: "Не ответил",
};
/** A contact in these statuses waits for the other side. */
export const WAITING: ReadonlySet<ContactStatus> = new Set(["sent"]);

export const DATE_KINDS = ["interview", "call", "deadline", "other"] as const;
export type DateKind = (typeof DATE_KINDS)[number];
export const DATE_KIND_LABEL: Record<DateKind, string> = { interview: "Интервью", call: "Звонок", deadline: "Дедлайн", other: "Другое" };

export const OPENING_STATES = ["new", "seen", "applied", "hidden"] as const;
export type OpeningState = (typeof OPENING_STATES)[number];

export const SOURCE_KINDS = ["ashby", "greenhouse", "lever", "apple", "google"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

// --- schemas --------------------------------------------------------------------

export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const iso = z.string().min(10);

export const contactSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(120),
  /** Who the person is: role, team, how the user knows them. */
  about: z.string().max(300).optional(),
  channel: z.enum(CHANNELS),
  /** @username or t.me link, email address, LinkedIn profile URL. */
  handle: z.string().max(300).optional(),
  /** Telegram chat id, when the chat exists in the user's account. */
  tgChatId: z.number().int().optional(),
  status: z.enum(CONTACT_STATUSES),
  /** The message to send (the agent drafts it, the user sends it). */
  message: z.string().max(4000).optional(),
  sentAt: iso.optional(),
  repliedAt: iso.optional(),
  /** First words of the reply the watch found. */
  reply: z.string().max(300).optional(),
  followUpAt: dateSchema.optional(),
  note: z.string().max(500).optional(),
  updatedAt: iso,
});
export type Contact = z.infer<typeof contactSchema>;

export const dateItemSchema = z.object({
  id: z.string(),
  kind: z.enum(DATE_KINDS),
  title: z.string().min(1).max(200),
  /** YYYY-MM-DD for a whole day, otherwise an ISO instant. */
  start: z.string(),
  end: z.string().optional(),
  /** Meeting link or address. */
  place: z.string().max(300).optional(),
  calendarEventId: z.string().optional(),
  remindedAt: iso.optional(),
});
export type DateItem = z.infer<typeof dateItemSchema>;

export const mailSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  from: z.string(),
  subject: z.string(),
  date: iso,
  snippet: z.string(),
});
export type Mail = z.infer<typeof mailSchema>;

export const applicationSchema = z.object({
  id: z.string(),
  company: z.string().min(1).max(120),
  role: z.string().min(1).max(200),
  url: z.string().max(1000).optional(),
  kind: z.enum(KINDS),
  location: z.string().max(200).optional(),
  stage: z.enum(STAGES),
  deadline: dateSchema.optional(),
  /** What the deadline is for when it is not the application itself. */
  deadlineNote: z.string().max(120).optional(),
  /** Folder in the docs repository, relative to its root. */
  folder: z.string(),
  threadId: z.string().optional(),
  workflowId: z.string().optional(),
  /** Gmail search for mail about the application, e.g. `from:(@google.com) "Student Researcher"`. */
  mailQuery: z.string().max(300).optional(),
  mail: z.array(mailSchema).default([]),
  contacts: z.array(contactSchema).default([]),
  dates: z.array(dateItemSchema).default([]),
  notes: z.string().max(2000).optional(),
  /** Calendar event of the deadline. */
  deadlineEventId: z.string().optional(),
  progress: z.object({ done: z.number(), total: z.number(), active: z.array(z.string()), at: iso }).optional(),
  stageHistory: z.array(z.object({ stage: z.enum(STAGES), at: iso })).default([]),
  openingKey: z.string().optional(),
  remindedDeadlineAt: iso.optional(),
  createdAt: iso,
  updatedAt: iso,
});
export type Application = z.infer<typeof applicationSchema>;

export const openingSchema = z.object({
  key: z.string(),
  source: z.enum(SOURCE_KINDS),
  company: z.string(),
  title: z.string(),
  location: z.string().optional(),
  url: z.string(),
  team: z.string().optional(),
  publishedAt: z.string().optional(),
  firstSeen: iso,
  lastSeen: iso,
  state: z.enum(OPENING_STATES),
  applicationId: z.string().optional(),
  digestedAt: iso.optional(),
});
export type Opening = z.infer<typeof openingSchema>;

export const sourceSchema = z.object({
  kind: z.enum(SOURCE_KINDS),
  /** Board slug for ashby / greenhouse / lever; a search query for apple / google. */
  slug: z.string().min(1),
  company: z.string().min(1),
});
export type Source = z.infer<typeof sourceSchema>;

export const configSchema = z.object({
  sources: z.array(sourceSchema),
  /** A title must contain one of these (case-insensitive) to count as an opening. */
  keywords: z.array(z.string()),
  /** And one of these topic words (empty: no topic check). */
  topics: z.array(z.string()).default(["research", "researcher", "scientist", "machine learning", "ml", "ai", "aiml", "deep learning", "generative", "diffusion", "llm", "language model", "neural", "computer vision", "nlp", "reinforcement learning"]),
  /** A title with a word that starts with one of these is dropped. */
  exclude: z.array(z.string()),
  digestHour: z.number().int().min(0).max(23),
  followUpDays: z.number().int().min(1).max(60),
  staleDays: z.number().int().min(1).max(60),
  lastDigest: iso.optional(),
  lastCareers: z.object({ at: iso, found: z.number(), added: z.number(), errors: z.array(z.string()) }).optional(),
  lastWatch: z.object({ at: iso, telegram: z.string(), gmail: z.string() }).optional(),
});
export type Config = z.infer<typeof configSchema>;

export function defaultConfig(): Config {
  return {
    sources: [
      { kind: "google", slug: "student researcher", company: "Google" },
      { kind: "google", slug: "research intern", company: "Google" },
      { kind: "apple", slug: "internship", company: "Apple" },
      { kind: "ashby", slug: "black-forest-labs", company: "Black Forest Labs" },
      { kind: "ashby", slug: "openai", company: "OpenAI" },
      { kind: "ashby", slug: "cohere", company: "Cohere" },
      { kind: "greenhouse", slug: "anthropic", company: "Anthropic" },
    ],
    keywords: ["intern", "internship", "student researcher", "phd", "residency", "resident", "working student", "werkstudent"],
    topics: ["research", "researcher", "scientist", "machine learning", "ml", "ai", "aiml", "deep learning", "generative", "diffusion", "llm", "language model", "neural", "computer vision", "nlp", "reinforcement learning"],
    exclude: ["sales", "recruit", "marketing", "account", "legal", "finance", "people", "retail", "specialist", "hardware", "business", "analytics", "product", "ux", "design", "mechanical", "manufacturing", "supply chain", "customer"],
    digestHour: 9,
    followUpDays: 5,
    staleDays: 4,
  };
}

// --- errors -----------------------------------------------------------------------

export class AppError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

// --- dates ------------------------------------------------------------------------

/** YYYY-MM-DD of `now` in Berlin. */
export function localDate(now: Date, tz = TZ): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Hour (0–23) of `now` in Berlin. */
export function localHour(now: Date, tz = TZ): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(now));
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Whole days from `today` to `day` (negative when it is past). */
export function daysBetween(today: string, day: string): number {
  return Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
}

export const isDateOnly = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

/** The Berlin day a date item falls on. */
export function dayOf(value: string): string {
  return isDateOnly(value) ? value : localDate(new Date(value));
}

/** `in 3 days`, `today`, `2 days ago`, in Russian. */
export function relativeDays(n: number): string {
  if (n === 0) return "сегодня";
  if (n === 1) return "завтра";
  if (n === -1) return "вчера";
  const abs = Math.abs(n);
  const word = plural(abs, "день", "дня", "дней");
  return n > 0 ? `через ${abs} ${word}` : `${abs} ${word} назад`;
}

export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

const MONTHS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
/** `12 дек` */
export function shortDate(day: string): string {
  const [, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[(month ?? 1) - 1]}`;
}

/** `12 дек 14:30` in Berlin, or `12 дек` for a whole day. */
export function whenText(value: string): string {
  if (isDateOnly(value)) return shortDate(value);
  const date = new Date(value);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  return `${shortDate(localDate(date))} ${time}`;
}

// --- ids and folders ---------------------------------------------------------------

export function slugify(text: string, max = 40): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= max) return slug || "x";
  // Cut at a word boundary so that ids do not end mid-word.
  const cut = slug.slice(0, max + 1);
  const at = cut.lastIndexOf("-");
  return (at > max / 2 ? cut.slice(0, at) : slug.slice(0, max)).replace(/-+$/g, "") || "x";
}

/** `google-student-researcher`; a suffix `-2`, `-3` … when the id is taken. */
export function newId(company: string, role: string, taken: (id: string) => boolean): string {
  const base = `${slugify(company, 24)}-${slugify(role, 32)}`.replace(/-+/g, "-");
  if (!taken(base)) return base;
  for (let i = 2; ; i++) if (!taken(`${base}-${i}`)) return `${base}-${i}`;
}

/** `applications/2026-12_google-student-researcher` */
export function folderFor(id: string, today: string): string {
  return `applications/${today.slice(0, 7)}_${id}`;
}

export function contactId(app: Application): string {
  let n = app.contacts.length + 1;
  while (app.contacts.some((contact) => contact.id === `c${n}`)) n++;
  return `c${n}`;
}

export function dateId(app: Application): string {
  let n = app.dates.length + 1;
  while (app.dates.some((item) => item.id === `d${n}`)) n++;
  return `d${n}`;
}

// --- the plan ------------------------------------------------------------------------

export interface PlanNode {
  id: string;
  title: string;
  description?: string;
  after?: string[];
  owner?: "agent" | "user";
  due?: string;
}

/** The standard workflow of an application (bb-plugin-workflow-graph plan JSON). */
export function planFor(app: Pick<Application, "id" | "company" | "role" | "deadline" | "folder">): { title: string; goal: string; nodes: PlanNode[] } {
  const f = app.folder;
  const due = app.deadline;
  const nodes: PlanNode[] = [
    { id: "posting", title: "Сохранить вакансию", description: `Текст вакансии и требования в \`${f}/posting.md\` (страницы вакансий пропадают). Дедлайн и формат подачи — в \`bb applications set ${app.id}\`.` },
    { id: "fit", title: "Разобрать требования", after: ["posting"], description: `Что просят и чем закрываем каждое требование: \`${f}/fit.md\`. Какие документы нужны.` },
    { id: "cv", title: "Собрать вариант CV", after: ["fit"], description: `Вариант в репо cv (\`cvs/<YYYY-MM>_<company>_<role>.tex\`), собранный PDF копируется в \`${f}/cv.pdf\`.` },
    { id: "letter", title: "Написать cover letter", after: ["fit"], description: `\`${f}/cover-letter.md\`. Если письмо не нужно — skip.` },
    { id: "answers", title: "Ответы для формы", after: ["fit"], description: `\`${f}/answers.md\`; типовые ответы берутся из банка \`applications/_bank/answers.md\`, новые туда добавляются.` },
    { id: "contacts", title: "Найти людей для реферала", after: ["fit"], description: `Кто может дать реферал или совет: \`bb applications contact add ${app.id} …\`, тексты сообщений — в \`--message\`.` },
    { id: "outreach", title: "Написать людям", owner: "user", after: ["contacts"], description: "Вкладка «Рефералы»: черновик в Telegram или Gmail, LinkedIn вручную. Отметить «Отправлено» — ответы ловит мониторинг." },
    { id: "review", title: "Проверить документы", owner: "user", after: ["cv", "letter", "answers"], description: "Вкладка «Заявка»: открыть каждый документ, оставить комментарии к выделенному тексту." },
    { id: "submit", title: "Подать заявку", owner: "user", after: ["review"], due, description: `После подачи: \`bb applications set ${app.id} --stage submitted\`.` },
    { id: "wait", title: "Дождаться ответа", after: ["submit"], description: "Почту и Telegram проверяет мониторинг; приглашение на интервью — `bb applications date add … --kind interview`." },
    { id: "prep", title: "Подготовиться к интервью", after: ["wait"], description: `\`${f}/interview-prep.md\`: статьи группы и интервьюеров, вопросы, рассказ о своих работах.` },
    { id: "interview", title: "Пройти интервью", owner: "user", after: ["prep"] },
  ];
  return {
    title: `${app.company}: ${app.role}`.slice(0, 120),
    goal: `Подать заявку${app.deadline ? ` до ${shortDate(app.deadline)}` : ""} и довести до ответа.`,
    nodes,
  };
}

// --- views ---------------------------------------------------------------------------

export interface ReferralCounts {
  total: number;
  sent: number;
  replied: number;
  referred: number;
}

export function referralCounts(app: Application): ReferralCounts {
  const counts = { total: app.contacts.length, sent: 0, replied: 0, referred: 0 };
  for (const contact of app.contacts) {
    if (contact.status !== "todo" && contact.status !== "draft") counts.sent++;
    if (contact.status === "replied" || contact.status === "referred" || contact.status === "declined") counts.replied++;
    if (contact.status === "referred") counts.referred++;
  }
  return counts;
}

/** Contacts that got no reply for `followUpDays` days, or whose follow-up day has come. */
export function followUpsDue(app: Application, today: string, followUpDays: number): Contact[] {
  return app.contacts.filter((contact) => {
    if (!WAITING.has(contact.status)) return false;
    if (contact.followUpAt) return contact.followUpAt <= today;
    if (!contact.sentAt) return false;
    return daysBetween(dayOf(contact.sentAt), today) >= followUpDays;
  });
}

/** The next interview, call or other dated item from today on. */
export function nextDate(app: Application, today: string): DateItem | undefined {
  return [...app.dates].filter((item) => dayOf(item.start) >= today).sort((a, b) => sortKey(a.start).localeCompare(sortKey(b.start)))[0];
}

const sortKey = (value: string) => (isDateOnly(value) ? `${value}T00:00` : new Date(value).toISOString());

/** One short line: what to do next. */
export function nextAction(app: Application, today: string, followUpDays: number): string {
  const date = nextDate(app, today);
  if (date && daysBetween(today, dayOf(date.start)) <= 7) return `${DATE_KIND_LABEL[date.kind]}: ${whenText(date.start)}`;
  const due = followUpsDue(app, today, followUpDays);
  if (due.length) return `Напомнить: ${due.map((contact) => contact.name).join(", ")}`;
  if (app.progress?.active.length) return app.progress.active[0]!;
  if (app.stage === "submitted") return "Ждём ответа";
  if (app.stage === "idea") return "Решить, подаём ли";
  return "";
}

export interface ApplicationView extends Application {
  daysLeft: number | null;
  referrals: ReferralCounts;
  next: string;
  followUps: string[];
}

export function viewOf(app: Application, today: string, followUpDays: number): ApplicationView {
  return {
    ...app,
    daysLeft: app.deadline && OPEN_STAGES.has(app.stage) && app.stage !== "interview" && app.stage !== "submitted" ? daysBetween(today, app.deadline) : null,
    referrals: referralCounts(app),
    next: nextAction(app, today, followUpDays),
    followUps: followUpsDue(app, today, followUpDays).map((contact) => contact.id),
  };
}

// --- filters ------------------------------------------------------------------------

export interface Filter {
  stages?: Stage[];
  kinds?: Kind[];
  search?: string;
  /** Only applications whose deadline is within N days (and not past). */
  deadlineDays?: number;
  /** Open stages only. */
  open?: boolean;
}

export function matches(app: ApplicationView, filter: Filter): boolean {
  if (filter.stages?.length && !filter.stages.includes(app.stage)) return false;
  if (filter.kinds?.length && !filter.kinds.includes(app.kind)) return false;
  if (filter.open && !OPEN_STAGES.has(app.stage)) return false;
  if (filter.deadlineDays !== undefined && (app.daysLeft === null || app.daysLeft < 0 || app.daysLeft > filter.deadlineDays)) return false;
  if (filter.search) {
    const words = filter.search.toLowerCase().split(/\s+/).filter(Boolean);
    const text = `${app.company} ${app.role} ${app.location ?? ""} ${app.notes ?? ""} ${app.contacts.map((contact) => contact.name).join(" ")}`.toLowerCase();
    if (!words.every((word) => text.includes(word))) return false;
  }
  return true;
}

/** Open applications first, by deadline; then the rest, newest first. */
export function byUrgency(a: ApplicationView, b: ApplicationView): number {
  const openA = OPEN_STAGES.has(a.stage) ? 0 : 1;
  const openB = OPEN_STAGES.has(b.stage) ? 0 : 1;
  if (openA !== openB) return openA - openB;
  const dueA = a.daysLeft ?? 10_000;
  const dueB = b.daysLeft ?? 10_000;
  if (dueA !== dueB) return dueA - dueB;
  return b.updatedAt.localeCompare(a.updatedAt);
}

// --- funnel ---------------------------------------------------------------------------

export interface Funnel {
  /** How many applications reached each step (an offer also counts as submitted and interviewed). */
  steps: Array<{ id: "all" | "submitted" | "interview" | "offer"; label: string; count: number }>;
  rejected: number;
  withdrawn: number;
  open: number;
}

const REACHED: Record<Stage, number> = { idea: 0, preparing: 0, submitted: 1, interview: 2, offer: 3, rejected: -1, withdrawn: -1 };

export function funnelOf(apps: readonly Application[]): Funnel {
  const reached = (app: Application): number => {
    const own = REACHED[app.stage];
    if (own >= 0) return own;
    // A rejection after an interview still counts the interview.
    return Math.max(0, ...app.stageHistory.map((entry) => REACHED[entry.stage]).filter((n) => n >= 0));
  };
  const count = (n: number) => apps.filter((app) => reached(app) >= n).length;
  return {
    steps: [
      { id: "all", label: "Всего", count: apps.length },
      { id: "submitted", label: "Подано", count: count(1) },
      { id: "interview", label: "Интервью", count: count(2) },
      { id: "offer", label: "Оффер", count: count(3) },
    ],
    rejected: apps.filter((app) => app.stage === "rejected").length,
    withdrawn: apps.filter((app) => app.stage === "withdrawn").length,
    open: apps.filter((app) => OPEN_STAGES.has(app.stage)).length,
  };
}

// --- openings ---------------------------------------------------------------------------

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BOUNDARY = "(?:^|[^\\p{L}\\p{N}])";
const END = "(?=$|[^\\p{L}\\p{N}])";
/** `word` as a whole word, with the given optional ending. */
const wordRe = (word: string, ending: string) => new RegExp(`${BOUNDARY}${escapeRe(word.trim().toLowerCase())}${ending}${END}`, "u");

/**
 * A posting counts when its title has a keyword (whole word: "intern" matches
 * "Intern" and "Internship", not "International"), a topic word when topics
 * are set, and no word that starts with an excluded one.
 */
export function titleMatches(title: string, config: Pick<Config, "keywords" | "exclude"> & { topics?: string[] }): boolean {
  const lower = title.toLowerCase();
  const words = (list: readonly string[] | undefined) => (list ?? []).filter((word) => word.trim());
  if (words(config.exclude).some((word) => new RegExp(`${BOUNDARY}${escapeRe(word.trim().toLowerCase())}`, "u").test(lower))) return false;
  const keywords = words(config.keywords);
  if (keywords.length && !keywords.some((word) => wordRe(word, "(?:s|ship|ships)?").test(lower))) return false;
  const topics = words(config.topics);
  if (topics.length && !topics.some((word) => wordRe(word, "s?").test(lower))) return false;
  return true;
}

// --- digest -------------------------------------------------------------------------------

export interface Digest {
  text: string;
  /** Applications whose deadline was announced. */
  deadlineIds: string[];
  /** Openings announced for the first time. */
  openingKeys: string[];
  empty: boolean;
}

/**
 * The morning Telegram message: dates today and tomorrow, deadlines within a
 * week, people to remind, applications that stand still, new openings.
 * Empty when there is nothing to say.
 */
export function buildDigest(apps: readonly Application[], openings: readonly Opening[], now: Date, config: Pick<Config, "followUpDays" | "staleDays">): Digest {
  const today = localDate(now);
  const open = apps.filter((app) => OPEN_STAGES.has(app.stage));
  const lines: string[] = [];

  const soon = open
    .flatMap((app) => app.dates.map((item) => ({ app, item, day: dayOf(item.start) })))
    .filter(({ day }) => day === today || day === addDays(today, 1))
    .sort((a, b) => sortKey(a.item.start).localeCompare(sortKey(b.item.start)));
  if (soon.length) {
    lines.push("📅 Сегодня и завтра");
    for (const { app, item } of soon) lines.push(`• ${whenText(item.start)} — ${item.title} (${app.company})${item.place ? `\n  ${item.place}` : ""}`);
    lines.push("");
  }

  const deadlines = open
    .filter((app) => app.deadline && (app.stage === "idea" || app.stage === "preparing"))
    .map((app) => ({ app, left: daysBetween(today, app.deadline!) }))
    .filter(({ left }) => left >= 0 && left <= 7)
    .sort((a, b) => a.left - b.left);
  if (deadlines.length) {
    lines.push("⏰ Дедлайны");
    for (const { app, left } of deadlines) {
      const progress = app.progress ? ` · план ${app.progress.done}/${app.progress.total}` : "";
      lines.push(`• ${app.company} — ${app.role}: ${shortDate(app.deadline!)}, ${relativeDays(left)}${progress}`);
    }
    lines.push("");
  }

  const followUps = open.flatMap((app) => followUpsDue(app, today, config.followUpDays).map((contact) => ({ app, contact })));
  if (followUps.length) {
    lines.push("✉️ Напомнить о себе");
    for (const { app, contact } of followUps) {
      const since = contact.sentAt ? `, написал ${shortDate(dayOf(contact.sentAt))}` : "";
      lines.push(`• ${contact.name} (${CHANNEL_LABEL[contact.channel]}) — ${app.company}${since}`);
    }
    lines.push("");
  }

  const stale = open.filter((app) => app.stage === "preparing" && daysBetween(dayOf(app.updatedAt), today) >= config.staleDays);
  if (stale.length) {
    lines.push("🐢 Стоят на месте");
    for (const app of stale) lines.push(`• ${app.company} — ${app.role}: без изменений ${relativeDays(-daysBetween(dayOf(app.updatedAt), today)).replace(" назад", "")}`);
    lines.push("");
  }

  const fresh = openings.filter((opening) => opening.state === "new" && !opening.digestedAt);
  if (fresh.length) {
    lines.push("🆕 Новые вакансии");
    for (const opening of fresh.slice(0, 8)) lines.push(`• ${opening.company}: ${opening.title}${opening.location ? ` (${opening.location})` : ""}\n  ${opening.url}`);
    if (fresh.length > 8) lines.push(`… и ещё ${fresh.length - 8} на странице Applications`);
    lines.push("");
  }

  const body = lines.join("\n").trim();
  return {
    text: body ? `💼 Заявки — ${shortDate(today)}\n\n${body}` : "",
    deadlineIds: deadlines.map(({ app }) => app.id),
    openingKeys: fresh.map((opening) => opening.key),
    empty: body === "",
  };
}

// --- messages ---------------------------------------------------------------------------------

/** The text an agent reads when a contact replies. */
export function replyNotice(app: Application, contact: Contact, where: string, text: string): string {
  return [
    `Ответ по заявке ${app.company} — ${app.role} (\`${app.id}\`): ${contact.name} ответил в ${where}.`,
    "",
    `> ${text.replace(/\s+/g, " ").slice(0, 280)}`,
    "",
    `Статус контакта ${contact.id} теперь «${CONTACT_STATUS_LABEL.replied}». Прочитай ответ целиком и предложи, что делать дальше; ничего не отправляй сам.`,
  ].join("\n");
}

export function mailNotice(app: Application, mail: Mail): string {
  return [
    `Новое письмо по заявке ${app.company} — ${app.role} (\`${app.id}\`).`,
    "",
    `От: ${mail.from}`,
    `Тема: ${mail.subject}`,
    `> ${mail.snippet.slice(0, 280)}`,
    "",
    "Прочитай письмо целиком (Gmail) и обнови стадию и даты заявки, если оно о них. Ничего не отправляй сам.",
  ].join("\n");
}

export function lineOf(app: ApplicationView): string {
  const parts = [
    app.id.padEnd(28),
    STAGE_LABEL[app.stage].padEnd(9),
    app.deadline ? `до ${shortDate(app.deadline)}${app.daysLeft !== null ? ` (${relativeDays(app.daysLeft)})` : ""}` : "без дедлайна",
    app.progress ? `план ${app.progress.done}/${app.progress.total}` : "",
    app.referrals.total ? `рефералы ${app.referrals.sent}/${app.referrals.total} написано, ${app.referrals.replied} ответили` : "",
  ].filter(Boolean);
  return `${parts.join("  ")}\n    ${app.company} — ${app.role}${app.next ? `\n    → ${app.next}` : ""}`;
}
