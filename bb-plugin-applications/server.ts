// bb-plugin-applications — job applications.
//
// - An application lives in the plugin's SQLite database (one JSON row). Its
//   documents live in a folder of the docs repository on the bb server; the
//   work happens in one bb thread with its own worktree of that repository.
// - `bb applications new` (or "Новая заявка" on the page) creates the record,
//   the plan as a workflow of bb-plugin-workflow-graph, and the thread with the
//   job-application skill, and opens the Заявка and Рефералы tabs in it.
// - Watchers (no model involved): replies of referral contacts in Telegram
//   (the tg-client daemon on this server) and Gmail, mail that matches an
//   application's Gmail search, and new postings on career pages. A reply goes
//   to the application's thread and to Telegram at once.
// - A morning Telegram digest: dates, deadlines, people to remind, stalled
//   applications, new openings.
// - Google Calendar gets the deadlines, interviews and calls.
//
// server.ts publishes "applications-changed" after every write.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { readSource, sourceKey } from "./src/careers";
import { addressOf, authUrl, envFilePath, exchangeCode, Google, readClient, type StoredToken } from "./src/google";
import {
  addDays,
  AppError,
  applicationSchema,
  buildDigest,
  byUrgency,
  CHANNELS,
  CONTACT_STATUS_LABEL,
  CONTACT_STATUSES,
  configSchema,
  contactId,
  contactSchema,
  DATE_KINDS,
  DATE_KIND_LABEL,
  dateId,
  dateItemSchema,
  dateSchema,
  dayOf,
  defaultConfig,
  folderFor,
  funnelOf,
  isDateOnly,
  KINDS,
  lineOf,
  localDate,
  localHour,
  mailNotice,
  newId,
  OPEN_STAGES,
  openingSchema,
  OPENING_STATES,
  planFor,
  replyNotice,
  shortDate,
  SOURCE_KINDS,
  sourceSchema,
  STAGES,
  STAGE_LABEL,
  titleMatches,
  viewOf,
  whenText,
  type Application,
  type ApplicationView,
  type Config,
  type Contact,
  type DateItem,
  type Opening,
} from "./src/model";
import { daemonSocket, helperPath, repliesSince, sendTelegram, tgCall, type TgChat, type TgHistory } from "./src/telegram";

export type { Application, ApplicationView, Config, Contact, DateItem, Opening } from "./src/model";

export const CHANGED = "applications-changed";
const CONFIG_KEY = "config";
const TOKEN_KEY = "google-token";
const STATE_KEY = "google-oauth-state";
const TAB_IDS = ["application", "referrals"] as const;
const TAB_TITLE: Record<(typeof TAB_IDS)[number], string> = { application: "Заявка", referrals: "Рефералы" };
const CALLBACK_PATH = "/google/callback";
const OPENINGS_KEEP_DAYS = 90;

const docSchema = z.object({ path: z.string(), name: z.string(), size: z.number(), modified: z.string(), dir: z.string() });
export type DocFile = z.infer<typeof docSchema>;

const viewSchema = applicationSchema.extend({
  daysLeft: z.number().nullable(),
  referrals: z.object({ total: z.number(), sent: z.number(), replied: z.number(), referred: z.number() }),
  next: z.string(),
  followUps: z.array(z.string()),
});

const googleStatusSchema = z.object({
  /** The OAuth client is in the dotenv file. */
  configured: z.boolean(),
  connected: z.boolean(),
  email: z.string().optional(),
  envFile: z.string(),
  callbackPath: z.string(),
  error: z.string().optional(),
});

const snapshotSchema = z.object({
  today: z.string(),
  apps: z.array(viewSchema),
  openings: z.array(openingSchema),
  config: configSchema,
  google: googleStatusSchema,
  funnel: z.object({
    steps: z.array(z.object({ id: z.enum(["all", "submitted", "interview", "offer"]), label: z.string(), count: z.number() })),
    rejected: z.number(),
    withdrawn: z.number(),
    open: z.number(),
  }),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const threadViewSchema = z.object({
  app: viewSchema.nullable(),
  environmentId: z.string().nullable(),
  docs: z.array(docSchema),
  docsError: z.string().optional(),
  google: googleStatusSchema,
  telegram: z.boolean(),
});
export type ThreadView = z.infer<typeof threadViewSchema>;

const ok = z.object({ ok: z.literal(true) });
const contactPatch = contactSchema.omit({ id: true, updatedAt: true }).partial();
const appPatch = z
  .object({
    company: z.string().min(1).max(120),
    role: z.string().min(1).max(200),
    url: z.string().max(1000),
    kind: z.enum(KINDS),
    location: z.string().max(200),
    stage: z.enum(STAGES),
    deadline: z.string(),
    deadlineNote: z.string().max(120),
    mailQuery: z.string().max(300),
    notes: z.string().max(2000),
  })
  .partial();

export const rpcContract = defineRpcContract({
  snapshot: { input: z.object({}).strict(), output: snapshotSchema },
  forThread: { input: z.object({ threadId: z.string() }).strict(), output: threadViewSchema },
  create: {
    input: z.object({ company: z.string().min(1), role: z.string().min(1), url: z.string().optional(), kind: z.enum(KINDS).optional(), deadline: z.string().optional(), location: z.string().optional(), thread: z.boolean().optional(), openingKey: z.string().optional() }).strict(),
    output: z.object({ id: z.string(), threadId: z.string().nullable() }),
  },
  update: { input: z.object({ id: z.string(), patch: appPatch }).strict(), output: ok },
  startThread: { input: z.object({ id: z.string() }).strict(), output: z.object({ threadId: z.string() }) },
  contactPut: { input: z.object({ id: z.string(), contactId: z.string().optional(), patch: contactPatch }).strict(), output: z.object({ contactId: z.string() }) },
  contactRemove: { input: z.object({ id: z.string(), contactId: z.string() }).strict(), output: ok },
  tgChats: { input: z.object({ query: z.string() }).strict(), output: z.array(z.object({ id: z.number(), title: z.string(), type: z.string() })) },
  tgDraft: { input: z.object({ id: z.string(), contactId: z.string() }).strict(), output: z.object({ chat: z.string() }) },
  gmailDraft: { input: z.object({ id: z.string(), contactId: z.string(), subject: z.string().min(1).max(200) }).strict(), output: z.object({ draftId: z.string() }) },
  openingState: { input: z.object({ key: z.string(), state: z.enum(OPENING_STATES) }).strict(), output: ok },
  refreshCareers: { input: z.object({}).strict(), output: z.object({ started: z.boolean() }) },
  runWatch: { input: z.object({}).strict(), output: z.object({ telegram: z.string(), gmail: z.string() }) },
  googleAuthUrl: { input: z.object({ origin: z.string().url() }).strict(), output: z.object({ url: z.string(), redirectUri: z.string() }) },
  googleDisconnect: { input: z.object({}).strict(), output: ok },
});

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    docsRoot: { type: "string", label: "Docs repository on the bb server (main checkout)", default: join(homedir(), "projects", "docs") },
    docsProject: { type: "project", label: "bb project of the docs repository (default: the project named docs)" },
    telegramHelper: { type: "string", label: "send-telegram helper", description: "Path to send_telegram/cli.py. Empty: $AGENTS_HOME/clis/send-telegram/send_telegram/cli.py.", default: "" },
    tgSocket: { type: "string", label: "tg-client daemon socket", description: "Empty: ~/services/tg-client/run/tgd.sock", default: "" },
    googleEnvFile: { type: "string", label: "Dotenv file with GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET", description: "Empty: ~/.config/bb-applications/google.env", default: "" },
    notify: { type: "boolean", label: "Send Telegram notifications and the morning digest", default: true },
  });

  // --- storage -------------------------------------------------------------------
  let config: Config;
  {
    const parsed = configSchema.safeParse(await bb.storage.kv.get<unknown>(CONFIG_KEY));
    config = clean(parsed.success ? parsed.data : defaultConfig());
    if (!parsed.success) await bb.storage.kv.set(CONFIG_KEY, config);
  }
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS applications (id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS openings (key TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  ]);
  const putApp = db.prepare(`INSERT INTO applications (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`);
  const dropApp = db.prepare(`DELETE FROM applications WHERE id = ?`);
  const putOpening = db.prepare(`INSERT INTO openings (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data`);
  const dropOpening = db.prepare(`DELETE FROM openings WHERE key = ?`);

  const apps = new Map<string, Application>();
  for (const row of db.prepare(`SELECT id, data FROM applications`).all() as Array<{ id: string; data: string }>) {
    const parsed = applicationSchema.safeParse(JSON.parse(row.data));
    if (parsed.success) apps.set(parsed.data.id, clean(parsed.data));
    else bb.log.warn(`skipping unreadable application ${row.id}: ${parsed.error.issues[0]?.message}`);
  }
  const openings = new Map<string, Opening>();
  for (const row of db.prepare(`SELECT key, data FROM openings`).all() as Array<{ key: string; data: string }>) {
    const parsed = openingSchema.safeParse(JSON.parse(row.data));
    if (parsed.success) openings.set(parsed.data.key, clean(parsed.data));
  }

  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }
  const publish = () => bb.realtime.publish(CHANGED, {});
  const now = () => new Date();
  const today = () => localDate(now());

  function save(app: Application, touch = true): Application {
    const next = clean(applicationSchema.parse(touch ? { ...app, updatedAt: now().toISOString() } : app));
    apps.set(next.id, next);
    putApp.run(next.id, JSON.stringify(next));
    publish();
    return next;
  }
  function saveOpenings(changed: Iterable<Opening>, removed: Iterable<string> = []) {
    db.transaction(() => {
      for (const raw of changed) {
        const opening = clean(raw);
        openings.set(opening.key, opening);
        putOpening.run(opening.key, JSON.stringify(opening));
      }
      for (const key of removed) {
        openings.delete(key);
        dropOpening.run(key);
      }
    })();
    publish();
  }
  async function saveConfig(next: Config) {
    config = clean(configSchema.parse(next));
    await bb.storage.kv.set(CONFIG_KEY, config);
    publish();
  }

  function find(id: string): Application {
    const key = id.trim();
    const app = apps.get(key) ?? [...apps.values()].find((item) => item.threadId === key);
    if (!app) throw new AppError(`no application ${id}`, "not_found", "Run `bb applications list` for ids.");
    return app;
  }
  function findContact(app: Application, id: string): Contact {
    const contact = app.contacts.find((item) => item.id === id.trim() || item.name.toLowerCase() === id.trim().toLowerCase());
    if (!contact) throw new AppError(`no contact ${id} in ${app.id}`, "not_found", `Run \`bb applications show ${app.id}\` for contact ids.`);
    return contact;
  }
  const views = (): ApplicationView[] => [...apps.values()].map((app) => viewOf(app, today(), config.followUpDays)).sort(byUrgency);

  // --- bb CLI (workflows) -------------------------------------------------------------
  function bbCli(): string | null {
    if (process.env.BB_CLI && existsSync(process.env.BB_CLI)) return process.env.BB_CLI;
    const machines = join(homedir(), ".bb-machines");
    try {
      for (const dir of readdirSync(machines)) {
        const path = join(machines, dir, "npm", "bin", "bb");
        if (existsSync(path)) return path;
      }
    } catch {
      // no machines directory
    }
    return null;
  }
  function runBb(args: string[], timeoutMs = 30_000): Promise<string> {
    const cli = bbCli();
    if (!cli) return Promise.reject(new Error("bb CLI not found"));
    const env = { ...process.env };
    delete env.BB_THREAD_ID;
    return new Promise((resolve, reject) => {
      execFile(cli, args, { timeout: timeoutMs, env, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
        if (error) reject(new Error((stderr.trim() || stdout.trim() || error.message).split("\n").slice(-3).join(" ")));
        else resolve(stdout);
      });
    });
  }

  async function createWorkflow(app: Application): Promise<string | undefined> {
    const args = ["workflow-graph", "create", "--plan", JSON.stringify(planFor(app)), "--no-thread", "--json"];
    if (app.threadId) args.push("--link", app.threadId);
    try {
      const out = JSON.parse(await runBb(args)) as { id?: string; workflow?: { id?: string } };
      return out.id ?? out.workflow?.id;
    } catch (error) {
      bb.log.warn(`workflow for ${app.id} not created: ${String(error)}`);
      return undefined;
    }
  }

  const progressRunning = new Set<string>();
  async function refreshProgress(app: Application): Promise<void> {
    if (!app.workflowId || progressRunning.has(app.id)) return;
    progressRunning.add(app.id);
    try {
      const workflow = JSON.parse(await runBb(["workflow-graph", "show", "-w", app.workflowId, "--json"])) as {
        nodes?: Array<{ title: string; status: string }>;
      };
      const nodes = workflow.nodes ?? [];
      const counted = nodes.filter((node) => node.status !== "skipped");
      const progress = {
        done: counted.filter((node) => node.status === "done").length,
        total: counted.length,
        active: nodes.filter((node) => node.status === "in_progress" || node.status === "waiting").map((node) => node.title),
        at: now().toISOString(),
      };
      await serialized(async () => {
        const current = apps.get(app.id);
        if (!current) return;
        const before = current.progress;
        if (before && before.done === progress.done && before.total === progress.total && before.active.join("|") === progress.active.join("|")) {
          save({ ...current, progress }, false);
          return;
        }
        save({ ...current, progress }, Boolean(before));
      });
    } catch (error) {
      bb.log.warn(`progress of ${app.id}: ${String(error)}`);
    } finally {
      progressRunning.delete(app.id);
    }
  }
  function refreshStaleProgress(maxAgeMs: number) {
    for (const app of apps.values()) {
      if (!app.workflowId || !OPEN_STAGES.has(app.stage)) continue;
      if (app.progress && Date.now() - Date.parse(app.progress.at) < maxAgeMs) continue;
      void refreshProgress(app);
    }
  }

  // --- threads ------------------------------------------------------------------------
  async function docsProject(): Promise<{ projectId: string; hostId: string | null }> {
    const { docsProject: chosen, docsRoot } = await settings.get();
    const projects = (await bb.sdk.projects.list({})) as Array<{ id: string; name?: string }>;
    const project = projects.find((p) => p.id === chosen) ?? projects.find((p) => p.name?.toLowerCase() === "docs");
    if (!project) throw new AppError("no docs project", "no_project", "Pick it in Settings → Installed plugins → Applications.");
    let hostId: string | null = null;
    try {
      const full = (await bb.sdk.projects.get({ projectId: project.id })) as { sources?: Array<{ hostId: string; path: string; isDefault?: boolean }> };
      hostId = full.sources?.find((source) => source.path === docsRoot)?.hostId ?? full.sources?.find((source) => source.isDefault)?.hostId ?? null;
    } catch (error) {
      bb.log.warn(`docs project sources: ${String(error)}`);
    }
    return { projectId: project.id, hostId };
  }

  function threadPrompt(app: Application): string {
    return [
      `Заявка: ${app.company} — ${app.role}. Id в Applications: \`${app.id}\` (\`bb applications show ${app.id}\`).`,
      app.url ? `Вакансия: ${app.url}` : "Ссылки на вакансию пока нет: спроси её у меня.",
      app.deadline ? `Дедлайн: ${shortDate(app.deadline)} (${app.deadline}).` : "Дедлайн неизвестен: найди его на странице вакансии и запиши через `bb applications set`.",
      `Папка заявки: \`${app.folder}\` в этом worktree репо docs; создай её из \`applications/_template/\`.`,
      "",
      "Работай по навыку job-application. План — во вкладке Workflow; шаги двигай через `bb workflow-graph`.",
      "Начни с шагов «Сохранить вакансию» и «Разобрать требования», потом покажи мне разбор и план документов одним коротким сообщением.",
      "Ничего не отправляй и не подавай сам: письма и сообщения — только черновики.",
    ].join("\n");
  }

  async function ensureTabs(threadId: string): Promise<void> {
    try {
      const { revision, tabs } = await bb.sdk.threads.tabs.get({ threadId });
      const ours = (actionId: string) => (tab: (typeof tabs)[number]) => tab.kind === "plugin-panel" && tab.pluginId === bb.pluginId && tab.actionId === actionId;
      const missing = TAB_IDS.filter((actionId) => !tabs.some(ours(actionId)));
      if (!missing.length) return;
      const next = [...tabs];
      for (const actionId of missing) {
        next.push({
          kind: "plugin-panel" as const,
          id: `plugin-panel:${encodeURIComponent(`${bb.pluginId}:${actionId}:`)}:none`,
          pluginId: bb.pluginId,
          actionId,
          paramsJson: null,
          title: TAB_TITLE[actionId],
        } as (typeof tabs)[number]);
      }
      await bb.sdk.threads.tabs.update({ threadId, expectedRevision: revision, tabs: next });
    } catch (error) {
      bb.log.warn(`tabs of ${threadId}: ${String(error)}`);
    }
  }

  async function spawnThread(app: Application): Promise<string> {
    const { projectId, hostId } = await docsProject();
    const thread = await bb.sdk.threads.spawn({
      projectId,
      environment: hostId
        ? { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } }
        : { type: "project-default" },
      title: `Заявка: ${app.company} — ${app.role}`.slice(0, 80),
      prompt: threadPrompt(app),
    } as Parameters<typeof bb.sdk.threads.spawn>[0]);
    return thread.id;
  }

  // --- creating ----------------------------------------------------------------------------
  interface NewInput {
    company: string;
    role: string;
    url?: string;
    kind?: (typeof KINDS)[number];
    deadline?: string;
    location?: string;
    mailQuery?: string;
    notes?: string;
    openingKey?: string;
    threadId?: string;
    thread: boolean;
  }

  async function create(input: NewInput): Promise<Application> {
    const stamp = now().toISOString();
    const id = newId(input.company, input.role, (candidate) => apps.has(candidate));
    let app = applicationSchema.parse({
      id,
      company: input.company.trim(),
      role: input.role.trim(),
      url: input.url?.trim() || undefined,
      kind: input.kind ?? "internship",
      location: input.location?.trim() || undefined,
      stage: "preparing",
      deadline: input.deadline ? dateSchema.parse(input.deadline) : undefined,
      folder: folderFor(id, today()),
      mailQuery: input.mailQuery?.trim() || undefined,
      notes: input.notes?.trim() || undefined,
      openingKey: input.openingKey,
      threadId: input.threadId,
      stageHistory: [{ stage: "preparing", at: stamp }],
      createdAt: stamp,
      updatedAt: stamp,
    });
    app = await serialized(async () => save(app));
    if (input.thread && !app.threadId) {
      const threadId = await spawnThread(app);
      app = await serialized(async () => save({ ...apps.get(id)!, threadId }));
    }
    const workflowId = await createWorkflow(app);
    if (workflowId) app = await serialized(async () => save({ ...apps.get(id)!, workflowId }));
    if (app.threadId) await ensureTabs(app.threadId);
    if (input.openingKey) {
      const opening = openings.get(input.openingKey);
      if (opening) saveOpenings([{ ...opening, state: "applied", applicationId: id }]);
    }
    void syncCalendar(id);
    void refreshProgress(app);
    return apps.get(id)!;
  }

  /** A thread for an application that has none (or a new one), linked to its workflow. */
  async function startThread(id: string): Promise<string> {
    const app = find(id);
    const threadId = await spawnThread(app);
    await serialized(async () => save({ ...apps.get(id)!, threadId }));
    if (app.workflowId) await runBb(["workflow-graph", "link", threadId, "-w", app.workflowId]).catch((error) => bb.log.warn(`link workflow: ${String(error)}`));
    else {
      const workflowId = await createWorkflow({ ...app, threadId });
      if (workflowId) await serialized(async () => save({ ...apps.get(id)!, workflowId }));
    }
    await ensureTabs(threadId);
    return threadId;
  }

  // --- updates ---------------------------------------------------------------------------------
  function applyPatch(app: Application, patch: z.infer<typeof appPatch>): Application {
    const next: Application = { ...app };
    if (patch.company !== undefined) next.company = patch.company.trim();
    if (patch.role !== undefined) next.role = patch.role.trim();
    if (patch.url !== undefined) next.url = patch.url.trim() || undefined;
    if (patch.kind !== undefined) next.kind = patch.kind;
    if (patch.location !== undefined) next.location = patch.location.trim() || undefined;
    if (patch.deadline !== undefined) {
      next.deadline = patch.deadline === "" ? undefined : dateSchema.parse(patch.deadline);
      next.remindedDeadlineAt = undefined;
    }
    if (patch.deadlineNote !== undefined) next.deadlineNote = patch.deadlineNote.trim() || undefined;
    if (patch.mailQuery !== undefined) next.mailQuery = patch.mailQuery.trim() || undefined;
    if (patch.notes !== undefined) next.notes = patch.notes.trim() || undefined;
    if (patch.stage !== undefined && patch.stage !== app.stage) {
      next.stage = patch.stage;
      next.stageHistory = [...app.stageHistory, { stage: patch.stage, at: now().toISOString() }];
    }
    return next;
  }

  async function update(id: string, patch: z.infer<typeof appPatch>): Promise<Application> {
    const app = await serialized(async () => save(applyPatch(find(id), patch)));
    if (patch.deadline !== undefined || patch.stage !== undefined || patch.company !== undefined || patch.role !== undefined) void syncCalendar(app.id);
    return app;
  }

  async function putContact(id: string, contactIdInput: string | undefined, patch: z.infer<typeof contactPatch>): Promise<Contact> {
    return serialized(async () => {
      const app = find(id);
      const stamp = now().toISOString();
      const existing = contactIdInput ? findContact(app, contactIdInput) : undefined;
      if (!existing && !patch.name) throw new AppError("a new contact needs --name", "invalid_value");
      const base: Contact = existing ?? { id: contactId(app), name: patch.name!, channel: patch.channel ?? "telegram", status: "todo", updatedAt: stamp };
      const contact = contactSchema.parse({ ...base, ...stripUndefined(patch), updatedAt: stamp });
      if (patch.status === "sent" && !contact.sentAt) contact.sentAt = stamp;
      if ((patch.status === "replied" || patch.status === "referred" || patch.status === "declined") && !contact.repliedAt) contact.repliedAt = stamp;
      if (patch.status === "sent" && existing?.status !== "sent") contact.followUpAt ??= addDays(today(), config.followUpDays);
      const contacts = existing ? app.contacts.map((item) => (item.id === existing.id ? contact : item)) : [...app.contacts, contact];
      save({ ...app, contacts });
      return contact;
    });
  }

  async function putDate(id: string, dateIdInput: string | undefined, patch: Partial<Omit<DateItem, "id">>): Promise<DateItem> {
    const item = await serialized(async () => {
      const app = find(id);
      const existing = dateIdInput ? app.dates.find((entry) => entry.id === dateIdInput) : undefined;
      if (dateIdInput && !existing) throw new AppError(`no date ${dateIdInput} in ${app.id}`, "not_found");
      if (!existing && (!patch.title || !patch.start)) throw new AppError("a new date needs --title and --start", "invalid_value");
      const item = dateItemSchema.parse({ ...(existing ?? { id: dateId(app), kind: "interview" }), ...stripUndefined(patch) });
      const dates = existing ? app.dates.map((entry) => (entry.id === existing.id ? item : entry)) : [...app.dates, item];
      const stage = item.kind === "interview" && (app.stage === "submitted" || app.stage === "preparing") ? "interview" : app.stage;
      save(applyPatch({ ...app, dates }, { stage }));
      return item;
    });
    void syncCalendar(id);
    return item;
  }

  // --- Telegram -------------------------------------------------------------------------------------
  const socket = async () => daemonSocket((await settings.get()).tgSocket);

  async function notify(text: string): Promise<string> {
    const s = await settings.get();
    if (!s.notify) return "notifications are off";
    return sendTelegram(helperPath(s.telegramHelper), text);
  }

  async function tellThread(app: Application, text: string): Promise<string> {
    if (!app.threadId) return "no thread";
    try {
      const result = await bb.sdk.threads.send({ threadId: app.threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] } as Parameters<typeof bb.sdk.threads.send>[0]);
      return (result as { delivery?: string }).delivery ?? "sent";
    } catch (error) {
      return `failed: ${String(error)}`;
    }
  }

  async function tgDraft(id: string, contactIdInput: string): Promise<string> {
    const app = find(id);
    const contact = findContact(app, contactIdInput);
    if (!contact.tgChatId) throw new AppError(`${contact.name} has no Telegram chat`, "no_chat", "Pick the chat in the Рефералы tab or pass --tg-chat <id> (telegram_chats finds it).");
    if (!contact.message) throw new AppError(`${contact.name} has no message text`, "no_message", "Write it with --message first.");
    const result = await tgCall<{ chat: string }>(await socket(), "draft", { chat_id: contact.tgChatId, text: contact.message });
    if (contact.status === "todo") await putContact(id, contact.id, { status: "draft" });
    return result.chat;
  }

  /** Replies in Telegram; drafts the user has sent become "sent". */
  async function watchTelegram(): Promise<string> {
    const path = await socket();
    let checked = 0;
    let replies = 0;
    let errors = 0;
    for (const app of [...apps.values()]) {
      if (!OPEN_STAGES.has(app.stage)) continue;
      for (const contact of app.contacts) {
        if (contact.channel !== "telegram" || !contact.tgChatId) continue;
        if (contact.status !== "sent" && contact.status !== "draft") continue;
        checked++;
        let history: TgHistory;
        try {
          history = await tgCall<TgHistory>(path, "history", { chat_id: contact.tgChatId, limit: 20 });
        } catch (error) {
          errors++;
          if (errors === 1) bb.log.warn(`telegram history: ${String(error)}`);
          if (/unavailable/.test(String(error))) return `daemon unavailable`;
          continue;
        }
        if (contact.status === "draft") {
          const mine = history.messages.filter((message) => message.from !== history.chat && Date.parse(message.date) > Date.parse(contact.updatedAt));
          if (mine.length) await putContact(app.id, contact.id, { status: "sent", sentAt: mine[0]!.date });
          continue;
        }
        const found = repliesSince(history, contact.sentAt ?? contact.updatedAt);
        if (!found.length) continue;
        replies++;
        const text = found.map((message) => message.text).join(" ").trim() || "(без текста)";
        const updated = await putContact(app.id, contact.id, { status: "replied", repliedAt: found[0]!.date, reply: text.slice(0, 300) });
        const fresh = apps.get(app.id)!;
        await tellThread(fresh, replyNotice(fresh, updated, "Telegram", text));
        await notify(`💬 ${contact.name} ответил в Telegram — ${app.company} (${app.role})\n\n${text.slice(0, 300)}`);
      }
    }
    return errors ? `${checked} checked, ${replies} replies, ${errors} errors` : `${checked} checked, ${replies} replies`;
  }

  // --- Google ---------------------------------------------------------------------------------------
  let googleError: string | undefined;
  async function googleClient(): Promise<Google | null> {
    const client = readClient(envFilePath((await settings.get()).googleEnvFile));
    const token = await bb.storage.kv.get<StoredToken>(TOKEN_KEY);
    if (!client || !token?.refreshToken) return null;
    return new Google(client, token);
  }
  async function googleStatus(): Promise<z.infer<typeof googleStatusSchema>> {
    const envFile = envFilePath((await settings.get()).googleEnvFile);
    const token = await bb.storage.kv.get<StoredToken>(TOKEN_KEY);
    return {
      configured: readClient(envFile) !== null,
      connected: Boolean(token?.refreshToken),
      email: token?.email,
      envFile,
      callbackPath: `/api/v1/plugins/${bb.pluginId}/http${CALLBACK_PATH}`,
      error: googleError,
    };
  }

  async function startGoogleAuth(origin: string): Promise<{ url: string; redirectUri: string }> {
    const status = await googleStatus();
    const client = readClient(status.envFile);
    if (!client) throw new AppError(`no Google OAuth client in ${status.envFile}`, "no_client", "Write GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET there with `bb secret request`.");
    const redirectUri = `${new URL(origin).origin}${status.callbackPath}`;
    const state = randomBytes(18).toString("base64url");
    await bb.storage.kv.set(STATE_KEY, { state, redirectUri, at: Date.now() });
    return { url: authUrl(client, redirectUri, state), redirectUri };
  }

  const page = (title: string, body: string) =>
    new Response(
      `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem"><h2>${title}</h2><p>${body}</p></body>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    );
  bb.http.route(
    "GET",
    CALLBACK_PATH,
    async (context) => {
      const url = new URL(context.req.url);
      const pending = await bb.storage.kv.get<{ state: string; redirectUri: string; at: number }>(STATE_KEY);
      if (!pending || url.searchParams.get("state") !== pending.state || Date.now() - pending.at > 15 * 60_000) return page("Ссылка устарела", "Начните подключение Google заново на странице Applications → Настройки.");
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      if (error || !code) return page("Google не подключён", `Google ответил: ${error ?? "нет кода"}.`);
      const client = readClient((await googleStatus()).envFile);
      if (!client) return page("Google не подключён", "Нет OAuth-клиента в dotenv-файле.");
      try {
        const token = await exchangeCode(client, code, pending.redirectUri);
        await bb.storage.kv.set(TOKEN_KEY, token);
        await bb.storage.kv.delete(STATE_KEY);
        googleError = undefined;
        publish();
        void syncAllCalendar();
        return page("Google подключён", `Аккаунт ${token.email ?? ""}. Вкладку можно закрыть.`);
      } catch (cause) {
        return page("Google не подключён", String(cause instanceof Error ? cause.message : cause));
      }
    },
    { auth: "none" },
  );

  // The OAuth client arrives from a bb page of the same origin (auth "local",
  // JSON only) and goes straight into the dotenv file; it is never logged.
  bb.http.route(
    "POST",
    "/google/client",
    async (context) => {
      const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      const body = (await context.req.json().catch(() => null)) as { clientId?: unknown; clientSecret?: unknown } | null;
      const clientId = typeof body?.clientId === "string" ? body.clientId.trim() : "";
      const clientSecret = typeof body?.clientSecret === "string" ? body.clientSecret.trim() : "";
      if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId) || !/^[\w-]{10,}$/.test(clientSecret)) return json(400, { ok: false, error: "not a Google OAuth client id and secret" });
      const file = envFilePath((await settings.get()).googleEnvFile);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      let kept: string[] = [];
      try {
        kept = readFileSync(file, "utf8").split("\n").filter((line) => line.trim() && !/^\s*(export\s+)?GOOGLE_CLIENT_(ID|SECRET)\s*=/.test(line));
      } catch {
        kept = [];
      }
      writeFileSync(file, [...kept, `GOOGLE_CLIENT_ID=${clientId}`, `GOOGLE_CLIENT_SECRET=${clientSecret}`, ""].join("\n"), { mode: 0o600 });
      chmodSync(file, 0o600);
      publish();
      return json(200, { ok: true });
    },
    { auth: "local" },
  );

  // Public pages the OAuth consent screen links to.
  bb.http.route("GET", "/about", () => page("bb applications", "A personal plugin of a bb workspace that tracks the owner's job applications: deadlines in Google Calendar, replies in Gmail. It is used only by the owner of this workspace."), { auth: "none" });
  bb.http.route(
    "GET",
    "/privacy",
    () =>
      page(
        "bb applications — privacy",
        "The plugin runs on the owner's own bb server and is used only by the owner. It reads message metadata in the owner's Gmail to notice replies about job applications, creates drafts the owner sends by hand, and writes application deadlines and interviews to the owner's Google Calendar. Data stays on the owner's server and is not shared with anyone. Access can be revoked at any time at myaccount.google.com/permissions.",
      ),
    { auth: "none" },
  );

  async function gmailDraft(id: string, contactIdInput: string, subject: string): Promise<string> {
    const app = find(id);
    const contact = findContact(app, contactIdInput);
    if (contact.channel !== "email" || !contact.handle?.includes("@")) throw new AppError(`${contact.name} has no email address`, "no_email", "Set --channel email --handle <address>.");
    if (!contact.message) throw new AppError(`${contact.name} has no message text`, "no_message");
    const google = await googleClient();
    if (!google) throw new AppError("Google is not connected", "no_google", "Connect it on the Applications page → Настройки.");
    const draftId = await google.createDraft(contact.handle, subject, contact.message);
    if (contact.status === "todo") await putContact(id, contact.id, { status: "draft" });
    return draftId;
  }

  /** Replies from contacts by email, sent drafts, and mail that matches each application's search. */
  async function watchGmail(): Promise<string> {
    const google = await googleClient();
    if (!google) return "not connected";
    let found = 0;
    try {
      for (const app of [...apps.values()]) {
        if (!OPEN_STAGES.has(app.stage)) continue;
        for (const contact of app.contacts) {
          if (contact.channel !== "email" || !contact.handle?.includes("@")) continue;
          const address = contact.handle.trim().toLowerCase();
          if (contact.status === "draft") {
            const after = Math.floor(Date.parse(contact.updatedAt) / 1000) - 60;
            const sent = await google.searchMail(`in:sent to:${address} after:${after}`, 1);
            if (sent.length) await putContact(app.id, contact.id, { status: "sent", sentAt: sent[0]!.date });
            continue;
          }
          if (contact.status !== "sent") continue;
          const after = Math.floor(Date.parse(contact.sentAt ?? contact.updatedAt) / 1000);
          const replies = (await google.searchMail(`from:${address} after:${after}`, 3)).filter((mail) => addressOf(mail.from) === address);
          if (!replies.length) continue;
          found++;
          const mail = replies[replies.length - 1]!;
          const updated = await putContact(app.id, contact.id, { status: "replied", repliedAt: mail.date, reply: mail.snippet.slice(0, 300) });
          const fresh = apps.get(app.id)!;
          await tellThread(fresh, replyNotice(fresh, updated, "Gmail", `${mail.subject}: ${mail.snippet}`));
          await notify(`💬 ${contact.name} ответил на письмо — ${app.company} (${app.role})\n\n${mail.subject}\n${mail.snippet.slice(0, 250)}`);
        }
        if (app.mailQuery) {
          const since = Math.floor(Date.parse(app.createdAt) / 1000);
          const mails = await google.searchMail(`(${app.mailQuery}) after:${since} -in:sent`, 10);
          const known = new Set(app.mail.map((mail) => mail.id));
          const fresh = mails.filter((mail) => !known.has(mail.id));
          if (fresh.length) {
            found += fresh.length;
            const saved = await serialized(async () => {
              const current = apps.get(app.id)!;
              return save({ ...current, mail: [...fresh.map((mail) => ({ id: mail.id, threadId: mail.threadId, from: mail.from, subject: mail.subject, date: mail.date, snippet: mail.snippet })), ...current.mail].slice(0, 30) });
            });
            // The first run only records what is already there.
            if (app.mail.length || Date.now() - Date.parse(app.createdAt) < 2 * 86_400_000) {
              for (const mail of fresh.reverse()) {
                const record = saved.mail.find((item) => item.id === mail.id)!;
                await tellThread(saved, mailNotice(saved, record));
                await notify(`📧 Письмо по заявке ${app.company} — ${app.role}\n\nОт: ${mail.from}\nТема: ${mail.subject}\n${mail.snippet.slice(0, 250)}`);
              }
            }
          }
        }
      }
      googleError = undefined;
    } catch (error) {
      googleError = String(error instanceof Error ? error.message : error);
      bb.log.warn(`gmail watch: ${googleError}`);
      return `error: ${googleError}`;
    }
    return `${found} new`;
  }

  // --- Calendar ------------------------------------------------------------------------------------
  async function syncCalendar(id: string): Promise<void> {
    const google = await googleClient();
    if (!google) return;
    const app = apps.get(id);
    if (!app) return;
    try {
      const title = `${app.company} — ${app.role}`;
      let deadlineEventId = app.deadlineEventId;
      const wantsDeadline = app.deadline && (app.stage === "idea" || app.stage === "preparing");
      if (wantsDeadline) {
        deadlineEventId = await google.putEvent(app.deadlineEventId, {
          title: `⏰ Дедлайн: ${title}${app.deadlineNote ? ` (${app.deadlineNote})` : ""}`,
          start: app.deadline!,
          description: [app.url, `bb applications show ${app.id}`].filter(Boolean).join("\n"),
        });
      } else if (app.deadlineEventId) {
        await google.deleteEvent(app.deadlineEventId);
        deadlineEventId = undefined;
      }
      const dates: DateItem[] = [];
      for (const item of app.dates) {
        if (item.kind === "deadline" && !wantsDeadline && item.start === app.deadline) {
          dates.push(item);
          continue;
        }
        const calendarEventId = await google.putEvent(item.calendarEventId, {
          title: `${DATE_KIND_LABEL[item.kind]}: ${item.title} — ${app.company}`,
          start: item.start,
          end: item.end,
          location: item.place,
          description: [item.place, app.url, `bb applications show ${app.id}`].filter(Boolean).join("\n"),
        });
        dates.push({ ...item, calendarEventId });
      }
      await serialized(async () => {
        const current = apps.get(id);
        if (!current) return;
        save({ ...current, deadlineEventId, dates: current.dates.map((item) => dates.find((entry) => entry.id === item.id && entry.start === item.start) ?? item) }, false);
      });
      googleError = undefined;
    } catch (error) {
      googleError = String(error instanceof Error ? error.message : error);
      bb.log.warn(`calendar for ${id}: ${googleError}`);
    }
  }
  async function syncAllCalendar() {
    for (const app of [...apps.values()]) if (OPEN_STAGES.has(app.stage)) await syncCalendar(app.id);
  }

  // --- interviews soon ---------------------------------------------------------------------------
  async function remindDates(): Promise<void> {
    const at = now();
    for (const app of [...apps.values()]) {
      if (!OPEN_STAGES.has(app.stage)) continue;
      for (const item of app.dates) {
        if (isDateOnly(item.start) || item.remindedAt) continue;
        const minutes = (Date.parse(item.start) - at.getTime()) / 60_000;
        if (minutes < 0 || minutes > 120) continue;
        await notify(`🔔 Через ${Math.round(minutes)} мин: ${DATE_KIND_LABEL[item.kind]} — ${item.title} (${app.company})${item.place ? `\n${item.place}` : ""}`);
        await serialized(async () => {
          const current = apps.get(app.id)!;
          save({ ...current, dates: current.dates.map((entry) => (entry.id === item.id ? { ...entry, remindedAt: at.toISOString() } : entry)) }, false);
        });
      }
    }
  }

  // --- watch ---------------------------------------------------------------------------------------
  let watching: Promise<{ telegram: string; gmail: string }> | null = null;
  function runWatch(): Promise<{ telegram: string; gmail: string }> {
    watching ??= (async () => {
      const telegram = await watchTelegram().catch((error) => `error: ${String(error)}`);
      const gmail = await watchGmail().catch((error) => `error: ${String(error)}`);
      await remindDates().catch((error) => bb.log.warn(`date reminders: ${String(error)}`));
      await saveConfig({ ...config, lastWatch: { at: now().toISOString(), telegram, gmail } });
      return { telegram, gmail };
    })().finally(() => {
      watching = null;
    });
    return watching;
  }

  // --- careers ------------------------------------------------------------------------------------
  let fetching: Promise<{ found: number; added: number; errors: string[] }> | null = null;
  function fetchCareers(): Promise<{ found: number; added: number; errors: string[] }> {
    fetching ??= (async () => {
      const stamp = now().toISOString();
      const errors: string[] = [];
      let found = 0;
      const changed: Opening[] = [];
      const known = new Set([...openings.values()].map((opening) => opening.key.split("|")[0]));
      for (const source of config.sources) {
        const prefix = sourceKey(source);
        const firstRun = !known.has(prefix);
        try {
          const postings = (await readSource(source)).filter((posting) => titleMatches(posting.title, config));
          found += postings.length;
          for (const posting of postings) {
            const key = `${prefix}|${posting.id}`;
            const existing = openings.get(key);
            if (existing) {
              changed.push({ ...existing, lastSeen: stamp, title: posting.title, location: posting.location ?? existing.location });
              continue;
            }
            changed.push(
              openingSchema.parse({
                key,
                source: source.kind,
                company: source.company,
                title: posting.title,
                location: posting.location,
                url: posting.url,
                team: posting.team,
                publishedAt: posting.publishedAt,
                firstSeen: stamp,
                lastSeen: stamp,
                state: "new",
                // What a new source lists on its first run is not news for the digest.
                digestedAt: firstRun ? stamp : undefined,
              }),
            );
          }
        } catch (error) {
          errors.push(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const added = changed.filter((opening) => opening.firstSeen === stamp).length;
      const cutoff = Date.now() - OPENINGS_KEEP_DAYS * 86_400_000;
      // Old postings, and postings that no longer match the keywords, go.
      const removed = [...openings.values()]
        .filter((opening) => opening.state !== "applied" && (Date.parse(opening.lastSeen) < cutoff || !titleMatches(opening.title, config)))
        .map((opening) => opening.key);
      saveOpenings(changed, removed);
      await saveConfig({ ...config, lastCareers: { at: stamp, found, added, errors } });
      return { found, added, errors };
    })().finally(() => {
      fetching = null;
    });
    return fetching;
  }

  // --- digest -------------------------------------------------------------------------------------
  async function sendDigest(force: boolean): Promise<string> {
    const at = now();
    const digest = buildDigest([...apps.values()], [...openings.values()], at, config);
    if (digest.empty) {
      await saveConfig({ ...config, lastDigest: at.toISOString() });
      return "nothing to send";
    }
    const result = await notify(digest.text);
    if (!result.startsWith("failed")) {
      const stamp = at.toISOString();
      saveOpenings(digest.openingKeys.map((key) => ({ ...openings.get(key)!, digestedAt: stamp })));
      await serialized(async () => {
        for (const id of digest.deadlineIds) save({ ...apps.get(id)!, remindedDeadlineAt: stamp }, false);
      });
      await saveConfig({ ...config, lastDigest: stamp });
    }
    return force ? `${result}\n\n${digest.text}` : result;
  }

  async function maybeDigest(): Promise<void> {
    const at = now();
    if (localHour(at) !== config.digestHour) return;
    if (config.lastDigest && localDate(new Date(config.lastDigest)) === localDate(at)) return;
    await fetchCareers().catch(() => undefined);
    refreshStaleProgress(0);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    const result = await sendDigest(false);
    bb.log.info(`digest: ${result}`);
  }

  // --- documents --------------------------------------------------------------------------------
  async function docsOf(app: Application): Promise<{ environmentId: string | null; docs: DocFile[]; error?: string }> {
    if (!app.threadId) return { environmentId: null, docs: [], error: "У заявки нет треда." };
    let environmentId: string | null = null;
    let root: string | null = null;
    try {
      const thread = (await bb.sdk.threads.get({ threadId: app.threadId })) as { environmentId?: string | null };
      environmentId = thread.environmentId ?? null;
      if (environmentId) root = ((await bb.sdk.environments.get({ environmentId })) as { path?: string | null }).path ?? null;
    } catch (error) {
      return { environmentId, docs: [], error: String(error) };
    }
    if (!root) return { environmentId, docs: [], error: "Окружение треда ещё не готово." };
    const folder = join(root, app.folder);
    if (!existsSync(folder)) return { environmentId, docs: [], error: `Папки ${app.folder} пока нет: её создаёт агент на первом шаге.` };
    const docs: DocFile[] = [];
    const walk = (dir: string, depth: number) => {
      for (const name of readdirSync(dir).sort()) {
        if (name.startsWith(".")) continue;
        const path = join(dir, name);
        const stat = statSync(path);
        if (stat.isDirectory()) {
          if (depth < 2) walk(path, depth + 1);
          continue;
        }
        docs.push({ path: relative(root!, path), name, size: stat.size, modified: stat.mtime.toISOString(), dir: relative(folder, dir) });
      }
    };
    walk(folder, 0);
    return { environmentId, docs };
  }

  // --- snapshot ---------------------------------------------------------------------------------
  async function snapshot(): Promise<Snapshot> {
    refreshStaleProgress(5 * 60_000);
    const list = views();
    const cutoff = Date.now() - 60 * 86_400_000;
    return {
      today: today(),
      apps: list,
      openings: [...openings.values()].filter((opening) => opening.state !== "hidden" && Date.parse(opening.lastSeen) > cutoff).sort((a, b) => b.firstSeen.localeCompare(a.firstSeen) || a.company.localeCompare(b.company)),
      config,
      google: await googleStatus(),
      funnel: funnelOf([...apps.values()]),
    };
  }

  // --- RPC ---------------------------------------------------------------------------------------
  const rpc = async <T>(body: () => Promise<T>): Promise<T> => {
    try {
      return clean(await body());
    } catch (error) {
      if (error instanceof AppError) throw new Error(`${error.message}${error.hint ? `. ${error.hint}` : ""}`);
      throw error;
    }
  };

  bb.rpc.register(rpcContract, {
    snapshot: () => rpc(snapshot),
    forThread: ({ threadId }) =>
      rpc(async () => {
        const app = [...apps.values()].find((item) => item.threadId === threadId) ?? null;
        const google = await googleStatus();
        const telegram = existsSync(await socket());
        if (!app) return { app: null, environmentId: null, docs: [], google, telegram };
        if (!app.progress || Date.now() - Date.parse(app.progress.at) > 60_000) void refreshProgress(app);
        const { environmentId, docs, error } = await docsOf(app);
        return { app: viewOf(app, today(), config.followUpDays), environmentId, docs, docsError: error, google, telegram };
      }),
    create: (input) =>
      rpc(async () => {
        const app = await create({ ...input, thread: input.thread ?? true });
        return { id: app.id, threadId: app.threadId ?? null };
      }),
    update: ({ id, patch }) =>
      rpc(async () => {
        await update(id, patch);
        return { ok: true as const };
      }),
    startThread: ({ id }) => rpc(async () => ({ threadId: await startThread(id) })),
    contactPut: ({ id, contactId: cid, patch }) => rpc(async () => ({ contactId: (await putContact(id, cid, patch)).id })),
    contactRemove: ({ id, contactId: cid }) =>
      rpc(() =>
        serialized(async () => {
          const app = find(id);
          const contact = findContact(app, cid);
          save({ ...app, contacts: app.contacts.filter((item) => item.id !== contact.id) });
          return { ok: true as const };
        }),
      ),
    tgChats: ({ query }) =>
      rpc(async () => {
        const result = await tgCall<{ chats: TgChat[] }>(await socket(), "chats", { list: "main", limit: 15, query });
        return result.chats.filter((chat) => chat.type === "private").map((chat) => ({ id: chat.id, title: chat.title, type: chat.type }));
      }),
    tgDraft: ({ id, contactId: cid }) => rpc(async () => ({ chat: await tgDraft(id, cid) })),
    gmailDraft: ({ id, contactId: cid, subject }) => rpc(async () => ({ draftId: await gmailDraft(id, cid, subject) })),
    openingState: ({ key, state }) =>
      rpc(async () => {
        const opening = openings.get(key);
        if (!opening) throw new AppError(`no opening ${key}`, "not_found");
        saveOpenings([{ ...opening, state }]);
        return { ok: true as const };
      }),
    refreshCareers: async () => {
      const started = fetching === null;
      void fetchCareers().catch(() => undefined);
      return { started };
    },
    runWatch: () => rpc(runWatch),
    googleAuthUrl: ({ origin }) => rpc(() => startGoogleAuth(origin)),
    googleDisconnect: () =>
      rpc(async () => {
        await bb.storage.kv.delete(TOKEN_KEY);
        publish();
        return { ok: true as const };
      }),
  });

  // --- schedules -----------------------------------------------------------------------------------
  bb.background.schedule("watch", "*/20 * * * *", async () => {
    await runWatch().catch((error) => bb.log.warn(`watch: ${String(error)}`));
  });
  bb.background.schedule("digest", "2 * * * *", async () => {
    await maybeDigest().catch((error) => bb.log.warn(`digest: ${String(error)}`));
  });
  bb.background.schedule("careers", "40 5,17 * * *", async () => {
    await fetchCareers().catch((error) => bb.log.warn(`careers: ${String(error)}`));
  });
  bb.background.schedule("progress", "*/10 * * * *", async () => refreshStaleProgress(9 * 60_000));

  // --- CLI ---------------------------------------------------------------------------------------
  async function guard(body: () => Promise<{ exitCode: number; stdout?: string }>) {
    try {
      return await body();
    } catch (error) {
      if (error instanceof AppError) throw new PluginCliError(error.message, { code: error.code, hint: error.hint });
      if (error instanceof z.ZodError) {
        const issue = error.issues[0];
        throw new PluginCliError(`${issue?.path.join(".") ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "invalid value"}`, { code: "invalid_value" });
      }
      throw error;
    }
  }
  const reply = (asJson: boolean, value: unknown, text: string) => ({ exitCode: 0, stdout: asJson ? JSON.stringify(value) : text });
  const json = { json: { type: "boolean", description: "Print JSON" } } as const;
  const appArg = { name: "id", description: "Application id (see bb applications list); in an application thread it may be omitted", required: false } as const;
  const resolve = (id: string | undefined, threadId: string | undefined) => {
    if (id) return find(id);
    if (threadId) return find(threadId);
    throw new AppError("which application?", "no_id", "Pass the id: bb applications list.");
  };

  function showText(app: Application): string {
    const view = viewOf(app, today(), config.followUpDays);
    const lines = [
      `${app.company} — ${app.role}  [${app.id}]`,
      `stage: ${STAGE_LABEL[app.stage]} (${app.stage}) · kind: ${app.kind}${app.location ? ` · ${app.location}` : ""}`,
      `deadline: ${app.deadline ? `${app.deadline}${app.deadlineNote ? ` (${app.deadlineNote})` : ""}` : "—"}`,
      app.url ? `url: ${app.url}` : null,
      `folder: ${app.folder} (docs repo)`,
      `thread: ${app.threadId ?? "—"} · workflow: ${app.workflowId ?? "—"}${app.progress ? ` (${app.progress.done}/${app.progress.total} done)` : ""}`,
      app.mailQuery ? `gmail search: ${app.mailQuery}` : null,
      app.notes ? `notes: ${app.notes}` : null,
      view.next ? `next: ${view.next}` : null,
      "",
      app.contacts.length ? "contacts:" : "contacts: none",
      ...app.contacts.map(
        (contact) =>
          `  ${contact.id}  ${contact.name} — ${contact.channel}${contact.handle ? ` ${contact.handle}` : ""}${contact.tgChatId ? ` (chat ${contact.tgChatId})` : ""}: ${CONTACT_STATUS_LABEL[contact.status]} (${contact.status})` +
          `${contact.sentAt ? `, sent ${contact.sentAt.slice(0, 10)}` : ""}${contact.followUpAt ? `, follow-up ${contact.followUpAt}` : ""}${contact.about ? `\n      ${contact.about}` : ""}${contact.message ? `\n      message: ${contact.message.replace(/\s+/g, " ").slice(0, 140)}${contact.message.length > 140 ? "…" : ""}` : ""}${contact.reply ? `\n      reply: ${contact.reply}` : ""}`,
      ),
      app.dates.length ? "dates:" : null,
      ...app.dates.map((item) => `  ${item.id}  ${DATE_KIND_LABEL[item.kind]}: ${item.title} — ${whenText(item.start)}${item.place ? ` · ${item.place}` : ""}${item.calendarEventId ? " · in calendar" : ""}`),
      app.mail.length ? "mail:" : null,
      ...app.mail.slice(0, 5).map((mail) => `  ${mail.date.slice(0, 10)}  ${mail.from} — ${mail.subject}`),
    ];
    return lines.filter((line) => line !== null).join("\n");
  }

  const appOptions = {
    company: { type: "string", description: "Company or lab" },
    role: { type: "string", description: "Position title as the posting gives it" },
    url: { type: "string", description: "Posting URL" },
    kind: { type: "enum", values: KINDS, description: "internship, student-researcher, full-time, phd, postdoc, other" },
    location: { type: "string", description: "City / country / remote" },
    deadline: { type: "string", description: "YYYY-MM-DD; '' clears it" },
    "deadline-note": { type: "string", description: "What the deadline is for, when not the application itself" },
    "mail-query": { type: "string", description: "Gmail search for mail about this application, e.g. 'from:(@google.com) \"Student Researcher\"'" },
    notes: { type: "string", description: "Free text" },
  } as const;

  const contactOptions = {
    name: { type: "string", description: "Person's name" },
    about: { type: "string", description: "Who they are: role, team, how the user knows them (max 300)" },
    channel: { type: "enum", values: CHANNELS, description: "telegram, email, linkedin, other" },
    handle: { type: "string", description: "@username / email address / LinkedIn URL" },
    "tg-chat": { type: "string", description: "Telegram chat id (telegram_chats or telegram_search find it)" },
    status: { type: "enum", values: CONTACT_STATUSES, description: "todo, draft, sent, replied, referred, declined, silent" },
    message: { type: "string", description: "Message text the user will send" },
    "message-file": { type: "string", description: "Read the message text from this file" },
    "follow-up": { type: "string", description: "YYYY-MM-DD: when to remind if there is no reply" },
    note: { type: "string", description: "Free text (max 500)" },
  } as const;

  async function readMessage(options: { message?: string; "message-file"?: string }): Promise<string | undefined> {
    if (options["message-file"]) {
      const { readFile } = await import("node:fs/promises");
      return (await readFile(options["message-file"], "utf8")).trim();
    }
    return options.message;
  }

  bb.cli.register(
    defineCli({
      name: "applications",
      summary: "Job applications: one thread per application, its plan, referral contacts with reply monitoring, deadlines in Calendar, the Applications page",
      description:
        "Application ids look like google-student-researcher. In an application's thread the id may be omitted. See the job-application skill for how a thread works through an application.",
      commands: {
        new: cliCommand({
          summary: "Create an application: record, docs folder name, workflow, and a thread with a worktree of the docs repo",
          options: {
            ...appOptions,
            "no-thread": { type: "boolean", description: "Do not start a thread (use --here to link the current one)" },
            here: { type: "boolean", description: "Use the thread you run in as the application's thread" },
            opening: { type: "string", description: "Key of an opening from `bb applications careers` this application comes from" },
            ...json,
          },
          run: ({ options }, ctx) =>
            guard(async () => {
              if (!options.company || !options.role) throw new AppError("--company and --role are required", "invalid_value");
              const app = await create({
                company: options.company,
                role: options.role,
                url: options.url,
                kind: options.kind,
                deadline: options.deadline,
                location: options.location,
                mailQuery: options["mail-query"],
                notes: options.notes,
                openingKey: options.opening,
                threadId: options.here ? ctx.threadId : undefined,
                thread: !options["no-thread"] && !options.here,
              });
              return reply(options.json, app, `${showText(app)}\n\nCreated.${app.threadId && !options.here ? " The thread starts with the job-application skill." : ""}`);
            }),
        }),
        list: cliCommand({
          summary: "List applications, open ones first by deadline",
          options: {
            stage: { type: "enum", values: STAGES, description: "Only this stage" },
            open: { type: "boolean", description: "Only idea, preparing, submitted, interview" },
            ...json,
          },
          run: ({ options }) =>
            guard(async () => {
              const list = views().filter((app) => (!options.stage || app.stage === options.stage) && (!options.open || OPEN_STAGES.has(app.stage)));
              return reply(options.json, list, list.length ? list.map(lineOf).join("\n") : "No applications.");
            }),
        }),
        show: cliCommand({
          summary: "Print one application in full: contacts, dates, mail",
          positionals: [appArg],
          options: json,
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const app = resolve(positionals.id, ctx.threadId);
              return reply(options.json, viewOf(app, today(), config.followUpDays), showText(app));
            }),
        }),
        set: cliCommand({
          summary: "Change fields of an application: stage, deadline, URL, Gmail search …",
          positionals: [appArg],
          options: {
            ...appOptions,
            stage: { type: "enum", values: STAGES, description: "idea, preparing, submitted, interview, offer, rejected, withdrawn" },
            thread: { type: "string", description: "Thread id to link (thr_…); also opens the tabs there" },
            workflow: { type: "string", description: "Workflow id to link (wf-…)" },
            ...json,
          },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              let app = resolve(positionals.id, ctx.threadId);
              app = await update(app.id, {
                company: options.company,
                role: options.role,
                url: options.url,
                kind: options.kind,
                location: options.location,
                deadline: options.deadline,
                deadlineNote: options["deadline-note"],
                mailQuery: options["mail-query"],
                notes: options.notes,
                stage: options.stage,
              });
              if (options.thread || options.workflow) {
                app = await serialized(async () => save({ ...apps.get(app.id)!, threadId: options.thread ?? app.threadId, workflowId: options.workflow ?? app.workflowId }));
                if (options.thread) await ensureTabs(options.thread);
                if (options.workflow) void refreshProgress(app);
              }
              return reply(options.json, app, showText(app));
            }),
        }),
        start: cliCommand({
          summary: "Start a thread (worktree of the docs repo, job-application skill) for an application that has none",
          positionals: [{ name: "id", description: "Application id", required: true }],
          options: { force: { type: "boolean", description: "Start a new thread even when one is linked" } },
          run: ({ positionals, options }) =>
            guard(async () => {
              const app = find(positionals.id);
              if (app.threadId && !options.force) throw new AppError(`${app.id} already has thread ${app.threadId}`, "has_thread", "Pass --force for a new one.");
              return { exitCode: 0, stdout: `Started ${await startThread(app.id)} for ${app.id}.` };
            }),
        }),
        plan: cliCommand({
          summary: "Print the standard workflow plan of an application (JSON for bb workflow-graph create)",
          positionals: [appArg],
          run: ({ positionals }, ctx) => guard(async () => ({ exitCode: 0, stdout: JSON.stringify(planFor(resolve(positionals.id, ctx.threadId)), null, 2) })),
        }),
        "contact add": cliCommand({
          summary: "Add a person to ask for a referral or advice",
          positionals: [appArg],
          options: { ...contactOptions, ...json },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const app = resolve(positionals.id, ctx.threadId);
              if (!options.name) throw new AppError("--name is required", "invalid_value");
              const contact = await putContact(app.id, undefined, {
                name: options.name,
                about: options.about,
                channel: options.channel ?? (options.handle?.includes("@") && options.handle.includes(".") && !options.handle.startsWith("@") ? "email" : options.handle?.includes("linkedin.com") ? "linkedin" : "telegram"),
                handle: options.handle,
                tgChatId: parseChatId(options["tg-chat"]),
                status: options.status,
                message: await readMessage(options),
                followUpAt: options["follow-up"],
                note: options.note,
              });
              return reply(options.json, contact, `Added ${contact.id}: ${contact.name} (${contact.channel}), ${CONTACT_STATUS_LABEL[contact.status]}.`);
            }),
        }),
        "contact set": cliCommand({
          summary: "Change a contact: status, message, chat id, follow-up date",
          positionals: [appArg, { name: "contact", description: "Contact id (c1) or name", required: true }],
          options: { ...contactOptions, ...json },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const app = resolve(positionals.id, ctx.threadId);
              const contact = await putContact(app.id, positionals.contact, {
                name: options.name,
                about: options.about,
                channel: options.channel,
                handle: options.handle,
                tgChatId: parseChatId(options["tg-chat"]),
                status: options.status,
                message: await readMessage(options),
                followUpAt: options["follow-up"],
                note: options.note,
              });
              return reply(options.json, contact, `${contact.id}: ${contact.name} — ${CONTACT_STATUS_LABEL[contact.status]}.`);
            }),
        }),
        "contact remove": cliCommand({
          summary: "Remove a contact",
          positionals: [appArg, { name: "contact", description: "Contact id (c1) or name", required: true }],
          run: ({ positionals }, ctx) =>
            guard(() =>
              serialized(async () => {
                const app = resolve(positionals.id, ctx.threadId);
                const contact = findContact(app, positionals.contact);
                save({ ...app, contacts: app.contacts.filter((item) => item.id !== contact.id) });
                return { exitCode: 0, stdout: `Removed ${contact.id} (${contact.name}).` };
              }),
            ),
        }),
        "contact draft": cliCommand({
          summary: "Put the contact's message as a draft into their Telegram chat or the user's Gmail (never sends)",
          positionals: [appArg, { name: "contact", description: "Contact id (c1) or name", required: true }],
          options: { subject: { type: "string", description: "Email subject (email contacts)" } },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const app = resolve(positionals.id, ctx.threadId);
              const contact = findContact(app, positionals.contact);
              if (contact.channel === "telegram") return { exitCode: 0, stdout: `Draft is in the Telegram chat "${await tgDraft(app.id, contact.id)}". The user sends it.` };
              if (contact.channel === "email") {
                if (!options.subject) throw new AppError("--subject is required for email", "invalid_value");
                return { exitCode: 0, stdout: `Gmail draft ${await gmailDraft(app.id, contact.id, options.subject)} is ready. The user sends it.` };
              }
              throw new AppError(`${contact.channel} has no drafts`, "no_drafts", "LinkedIn: the user copies the text from the Рефералы tab.");
            }),
        }),
        "date add": cliCommand({
          summary: "Add an interview, call or other date (goes to Google Calendar); an interview moves the stage to interview",
          positionals: [appArg],
          options: {
            kind: { type: "enum", values: DATE_KINDS, description: "interview, call, deadline, other (default interview)" },
            title: { type: "string", description: "What it is, e.g. 'Technical interview with X'" },
            start: { type: "string", description: "YYYY-MM-DD (whole day) or YYYY-MM-DDTHH:MM in Berlin time, or a full ISO time" },
            end: { type: "string", description: "Same formats; default one hour after start" },
            place: { type: "string", description: "Meeting link or address" },
            ...json,
          },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const app = resolve(positionals.id, ctx.threadId);
              const item = await putDate(app.id, undefined, { kind: options.kind ?? "interview", title: options.title, start: options.start ? parseWhen(options.start) : undefined, end: options.end ? parseWhen(options.end) : undefined, place: options.place });
              return reply(options.json, item, `Added ${item.id}: ${DATE_KIND_LABEL[item.kind]} — ${item.title}, ${whenText(item.start)}.`);
            }),
        }),
        "date set": cliCommand({
          summary: "Change a date",
          positionals: [appArg, { name: "date", description: "Date id (d1)", required: true }],
          options: {
            kind: { type: "enum", values: DATE_KINDS, description: "interview, call, deadline, other" },
            title: { type: "string", description: "Title" },
            start: { type: "string", description: "New start" },
            end: { type: "string", description: "New end" },
            place: { type: "string", description: "Link or address" },
          },
          run: ({ positionals, options }, ctx) =>
            guard(async () => {
              const app = resolve(positionals.id, ctx.threadId);
              const item = await putDate(app.id, positionals.date, { kind: options.kind, title: options.title, start: options.start ? parseWhen(options.start) : undefined, end: options.end ? parseWhen(options.end) : undefined, place: options.place });
              return { exitCode: 0, stdout: `${item.id}: ${item.title}, ${whenText(item.start)}.` };
            }),
        }),
        "date remove": cliCommand({
          summary: "Remove a date (and its calendar event)",
          positionals: [appArg, { name: "date", description: "Date id (d1)", required: true }],
          run: ({ positionals }, ctx) =>
            guard(async () => {
              const app = resolve(positionals.id, ctx.threadId);
              const item = app.dates.find((entry) => entry.id === positionals.date);
              if (!item) throw new AppError(`no date ${positionals.date}`, "not_found");
              await serialized(async () => save({ ...apps.get(app.id)!, dates: apps.get(app.id)!.dates.filter((entry) => entry.id !== item.id) }));
              if (item.calendarEventId) await (await googleClient())?.deleteEvent(item.calendarEventId).catch(() => undefined);
              return { exitCode: 0, stdout: `Removed ${item.id}.` };
            }),
        }),
        remove: cliCommand({
          summary: "Delete an application record (its folder, thread and workflow stay)",
          positionals: [{ name: "id", description: "Application id", required: true }],
          options: { yes: { type: "boolean", description: "Confirm" } },
          run: ({ positionals, options }) =>
            guard(async () => {
              const app = find(positionals.id);
              if (!options.yes) throw new AppError(`this deletes ${app.id}; pass --yes`, "confirm");
              const google = await googleClient();
              if (google) for (const id of [app.deadlineEventId, ...app.dates.map((item) => item.calendarEventId)]) if (id) await google.deleteEvent(id).catch(() => undefined);
              await serialized(async () => {
                apps.delete(app.id);
                dropApp.run(app.id);
                publish();
              });
              return { exitCode: 0, stdout: `Deleted ${app.id}.` };
            }),
        }),
        watch: cliCommand({
          summary: "Check Telegram and Gmail for replies now (runs every 20 minutes on its own)",
          options: json,
          run: ({ options }) => guard(async () => { const result = await runWatch(); return reply(options.json, result, `telegram: ${result.telegram}\ngmail: ${result.gmail}`); }),
        }),
        digest: cliCommand({
          summary: "The morning Telegram digest: print it (--dry-run) or send it now",
          options: { "dry-run": { type: "boolean", description: "Print, do not send" } },
          run: ({ options }) =>
            guard(async () => {
              if (options["dry-run"]) {
                const digest = buildDigest([...apps.values()], [...openings.values()], now(), config);
                return { exitCode: 0, stdout: digest.text || "(empty: nothing to send)" };
              }
              return { exitCode: 0, stdout: await sendDigest(true) };
            }),
        }),
        careers: cliCommand({
          summary: "Openings found on career pages; --fetch reads the sources now",
          options: {
            fetch: { type: "boolean", description: "Read the sources first (up to a minute)" },
            all: { type: "boolean", description: "Also seen and hidden ones" },
            ...json,
          },
          run: ({ options }) =>
            guard(async () => {
              const report = options.fetch ? await fetchCareers() : null;
              const list = [...openings.values()].filter((opening) => options.all || opening.state === "new").sort((a, b) => b.firstSeen.localeCompare(a.firstSeen));
              const head = report ? `${report.found} matching postings, ${report.added} new${report.errors.length ? `\nerrors:\n  ${report.errors.join("\n  ")}` : ""}\n\n` : "";
              return reply(options.json, { report, openings: list }, `${head}${list.map((opening) => `${opening.state.padEnd(7)} ${opening.company}: ${opening.title}${opening.location ? ` (${opening.location})` : ""}\n        ${opening.url}\n        key: ${opening.key}`).join("\n") || "No openings."}`);
            }),
        }),
        "careers set": cliCommand({
          summary: "Mark an opening: seen, hidden, new",
          positionals: [{ name: "key", description: "Opening key", required: true }],
          options: { state: { type: "enum", values: OPENING_STATES, description: "new, seen, applied, hidden" } },
          run: ({ positionals, options }) =>
            guard(async () => {
              const opening = openings.get(positionals.key);
              if (!opening) throw new AppError(`no opening ${positionals.key}`, "not_found");
              saveOpenings([{ ...opening, state: options.state ?? "seen" }]);
              return { exitCode: 0, stdout: "ok" };
            }),
        }),
        "source add": cliCommand({
          summary: "Watch one more career page",
          options: {
            kind: { type: "enum", values: SOURCE_KINDS, description: "ashby, greenhouse, lever (board slug), apple, google (search query)" },
            slug: { type: "string", description: "Board slug (jobs.ashbyhq.com/<slug>) or search query" },
            company: { type: "string", description: "Company name to show" },
          },
          run: ({ options }) =>
            guard(async () => {
              const source = sourceSchema.parse({ kind: options.kind, slug: options.slug, company: options.company });
              const postings = await readSource(source);
              await saveConfig({ ...config, sources: [...config.sources.filter((item) => sourceKey(item) !== sourceKey(source)), source] });
              return { exitCode: 0, stdout: `Added ${sourceKey(source)}: ${postings.length} postings now, ${postings.filter((posting) => titleMatches(posting.title, config)).length} match the keywords.` };
            }),
        }),
        "source remove": cliCommand({
          summary: "Stop watching a career page",
          positionals: [{ name: "source", description: "kind:slug as `bb applications config` prints it", required: true }],
          run: ({ positionals }) =>
            guard(async () => {
              const sources = config.sources.filter((item) => sourceKey(item) !== positionals.source);
              if (sources.length === config.sources.length) throw new AppError(`no source ${positionals.source}`, "not_found");
              await saveConfig({ ...config, sources });
              return { exitCode: 0, stdout: "Removed." };
            }),
        }),
        config: cliCommand({
          summary: "Show or change the settings of the watch and the digest",
          options: {
            keywords: { type: "string", description: "Comma-separated words; a posting title needs one of them" },
            exclude: { type: "string", description: "Comma-separated words that drop a posting (a title word starting with one)" },
            topics: { type: "string", description: "Comma-separated topic words; a posting title needs one of them too ('' turns the check off)" },
            "digest-hour": { type: "integer", min: 0, max: 23, description: "Hour of the morning digest, Berlin time" },
            "follow-up-days": { type: "integer", min: 1, max: 60, description: "Days without a reply before the digest says to remind" },
            "stale-days": { type: "integer", min: 1, max: 60, description: "Days without changes before an application counts as stalled" },
            ...json,
          },
          run: ({ options }) =>
            guard(async () => {
              const split = (value: string) => value.split(",").map((word) => word.trim()).filter(Boolean);
              if (options.keywords !== undefined || options.exclude !== undefined || options.topics !== undefined || options["digest-hour"] !== undefined || options["follow-up-days"] !== undefined || options["stale-days"] !== undefined) {
                await saveConfig({
                  ...config,
                  keywords: options.keywords !== undefined ? split(options.keywords) : config.keywords,
                  exclude: options.exclude !== undefined ? split(options.exclude) : config.exclude,
                  topics: options.topics !== undefined ? split(options.topics) : config.topics,
                  digestHour: options["digest-hour"] ?? config.digestHour,
                  followUpDays: options["follow-up-days"] ?? config.followUpDays,
                  staleDays: options["stale-days"] ?? config.staleDays,
                });
              }
              const google = await googleStatus();
              const text = [
                `digest: ${config.digestHour}:00 Berlin · follow-up after ${config.followUpDays} days · stalled after ${config.staleDays} days`,
                `keywords: ${config.keywords.join(", ")}`,
                `topics: ${config.topics.join(", ") || "(no topic check)"}`,
                `exclude: ${config.exclude.join(", ")}`,
                "sources:",
                ...config.sources.map((source) => `  ${sourceKey(source)}  (${source.company})`),
                `google: ${google.connected ? `connected (${google.email ?? "?"})` : google.configured ? "client configured, not connected" : `no client in ${google.envFile}`}${google.error ? ` — last error: ${google.error}` : ""}`,
                `last watch: ${config.lastWatch ? `${config.lastWatch.at} — telegram ${config.lastWatch.telegram}; gmail ${config.lastWatch.gmail}` : "never"}`,
                `last careers fetch: ${config.lastCareers ? `${config.lastCareers.at} — ${config.lastCareers.found} found, ${config.lastCareers.added} new${config.lastCareers.errors.length ? `; errors: ${config.lastCareers.errors.join("; ")}` : ""}` : "never"}`,
                `last digest: ${config.lastDigest ?? "never"}`,
              ].join("\n");
              return reply(options.json, { config, google }, text);
            }),
        }),
        "google auth-url": cliCommand({
          summary: "Print the Google consent URL (the page's Настройки tab has a button for it)",
          options: { origin: { type: "string", description: "Public origin of this bb, e.g. https://name.getbb.app" } },
          run: ({ options }) =>
            guard(async () => {
              if (!options.origin) throw new AppError("--origin is required", "invalid_value", "The origin the user opens bb at; the redirect URI is <origin>" + (await googleStatus()).callbackPath);
              const { url, redirectUri } = await startGoogleAuth(options.origin);
              return { exitCode: 0, stdout: `Redirect URI (must be registered in the OAuth client): ${redirectUri}\n\n${url}` };
            }),
        }),
      },
    }),
  );

  /** YYYY-MM-DD stays a day; YYYY-MM-DDTHH:MM is Berlin wall-clock time; anything with a zone is an instant. */
  function parseWhen(input: string): string {
    const value = input.trim();
    if (isDateOnly(value)) return value;
    const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(value);
    if (local) {
      // Find the UTC instant whose Berlin wall-clock time is the given one.
      const guess = Date.parse(`${local[1]}T${local[2]}:${local[3]}:00Z`);
      for (const offset of [60, 120, 0]) {
        const instant = new Date(guess - offset * 60_000);
        const text = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);
        if (text.replace(" ", "T") === `${local[1]}T${local[2]}:${local[3]}`) return instant.toISOString();
      }
      return new Date(guess - 60 * 60_000).toISOString();
    }
    const instant = Date.parse(value);
    if (Number.isNaN(instant)) throw new AppError(`not a date: ${input}`, "bad_date", "Use YYYY-MM-DD or YYYY-MM-DDTHH:MM (Berlin time).");
    return new Date(instant).toISOString();
  }

  // Start-up: progress of open applications, and a first fetch of career pages when there was none.
  setTimeout(() => {
    refreshStaleProgress(0);
    if (!config.lastCareers) void fetchCareers().catch(() => undefined);
  }, 20_000);
  void dayOf;
}

/** Drops undefined fields: RPC results and stored rows are plain JSON. */
function clean<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function parseChatId(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const id = Number(value.trim());
  if (!Number.isSafeInteger(id)) throw new AppError(`not a chat id: ${value}`, "invalid_value", "Pass the numeric chat id from telegram_chats.");
  return id;
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}
