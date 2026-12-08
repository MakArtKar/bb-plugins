// The two tabs of an application's thread:
// - Заявка: stage, deadline, plan progress, the documents of the folder (one
//   click opens them; Markdown in the comment viewer, PDF in the PDF viewer),
//   dates and mail.
// - Рефералы: the people asked for a referral, the message for each, drafts
//   in Telegram or Gmail, LinkedIn by hand, and statuses.
import { useEffect, useState } from "react";
import { experimental_copyToClipboard, UrlLink, useBbNavigate, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { DocFile, ThreadView } from "../../server";
import {
  CHANNEL_LABEL,
  CHANNELS,
  CONTACT_STATUS_LABEL,
  CONTACT_STATUSES,
  DATE_KIND_LABEL,
  dayOf,
  KIND_LABEL,
  relativeDays,
  shortDate,
  STAGE_LABEL,
  STAGES,
  whenText,
  type ApplicationView,
  type Channel,
  type Contact,
  type ContactStatus,
  type Stage,
} from "../model";
import { ago, Bar, deadlineTone, Empty, errorText, MD_OPENER, PALETTE_CSS, Section, selectClass, StageDot, textareaClass, useThreadView, type Rpc } from "./common";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

function NotLinked({ error }: { error: string | null }) {
  return (
    <Empty>
      {error ?? (
        <>
          Тред не привязан к заявке.
          <br />
          Новая заявка — на странице Applications; привязать этот тред: <code className="text-xs">bb applications set &lt;id&gt; --thread $BB_THREAD_ID</code>
        </>
      )}
    </Empty>
  );
}

// --- Заявка ---------------------------------------------------------------------------

export function ApplicationTab({ threadId }: ExperimentalThreadTabProps) {
  const { view, error, rpc, setError } = useThreadView(threadId);
  if (!view) return <Empty>{error ?? "Загрузка…"}</Empty>;
  if (!view.app) return <NotLinked error={error} />;
  const report = (cause: unknown) => setError(errorText(cause));
  return (
    <div className="ap-root h-full overflow-y-auto px-4 py-3">
      <style>{PALETTE_CSS}</style>
      {error ? <p className="mb-2 text-xs text-destructive">{error}</p> : null}
      <Header app={view.app} rpc={rpc} report={report} />
      <Documents view={view} />
      <Dates app={view.app} />
      <Mail app={view.app} />
    </div>
  );
}

function Header({ app, rpc, report }: { app: ApplicationView; rpc: Rpc; report: (cause: unknown) => void }) {
  const [deadline, setDeadline] = useState(app.deadline ?? "");
  useEffect(() => setDeadline(app.deadline ?? ""), [app.deadline]);
  return (
    <div className="mb-4">
      <div className="text-base font-medium leading-snug">{app.company}</div>
      <div className="text-sm text-muted-foreground">
        {app.role} · {KIND_LABEL[app.kind]}
        {app.location ? ` · ${app.location}` : ""}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
        <label className="inline-flex items-center gap-1.5">
          <StageDot stage={app.stage} />
          <select className="bg-transparent" value={app.stage} onChange={(event) => void rpc.call("update", { id: app.id, patch: { stage: event.target.value as Stage } }).catch(report)} aria-label="Стадия">
            {STAGES.map((stage) => (
              <option key={stage} value={stage}>
                {STAGE_LABEL[stage]}
              </option>
            ))}
          </select>
        </label>
        <label className={cn("inline-flex items-center gap-1.5", deadlineTone(app.daysLeft))}>
          дедлайн
          <input
            type="date"
            className="bg-transparent"
            value={deadline}
            onChange={(event) => setDeadline(event.target.value)}
            onBlur={() => deadline !== (app.deadline ?? "") && void rpc.call("update", { id: app.id, patch: { deadline } }).catch(report)}
          />
          {app.daysLeft !== null ? <span className="text-xs">{relativeDays(app.daysLeft)}</span> : null}
        </label>
        {app.progress ? <Bar done={app.progress.done} total={app.progress.total} /> : null}
        {app.url ? (
          <UrlLink href={app.url} className="text-xs text-muted-foreground hover:underline">
            вакансия ↗
          </UrlLink>
        ) : null}
      </div>
      {app.next ? <p className="mt-2 text-xs text-muted-foreground">Дальше: {app.next}</p> : null}
    </div>
  );
}

const DOC_ORDER = ["posting.md", "fit.md", "cv.pdf", "cover-letter.md", "cover-letter.pdf", "answers.md", "referral-messages.md", "interview-prep.md"];

function Documents({ view }: { view: ThreadView }) {
  const nav = useBbNavigate();
  const docs = [...view.docs].sort((a, b) => {
    const ia = DOC_ORDER.indexOf(a.name);
    const ib = DOC_ORDER.indexOf(b.name);
    if (a.dir !== b.dir) return a.dir.localeCompare(b.dir);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.name.localeCompare(b.name);
  });
  const open = (doc: DocFile) => {
    if (!view.environmentId) return;
    const markdown = /\.(md|markdown)$/i.test(doc.name);
    nav.experimental_openFilePreview({
      target: { kind: "workspace", environmentId: view.environmentId, path: doc.path },
      location: null,
      ...(markdown ? { opener: MD_OPENER } : {}),
    } as Parameters<typeof nav.experimental_openFilePreview>[0]);
  };
  return (
    <Section title="Документы" aside={<span className="text-xs text-muted-foreground">{view.app?.folder}</span>}>
      {docs.length === 0 ? (
        <p className="text-sm text-muted-foreground">{view.docsError ?? "Пусто."}</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {docs.map((doc) => (
            <li key={doc.path}>
              <button type="button" onClick={() => open(doc)} className="flex w-full items-center gap-2 py-1.5 text-left hover:bg-state-hover">
                <Icon name={doc.name.endsWith(".pdf") ? "FileText" : "File"} className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm">
                  {doc.dir ? <span className="text-muted-foreground">{doc.dir}/</span> : null}
                  {doc.name}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">{ago(doc.modified)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs text-muted-foreground">Markdown открывается с комментариями: выделите текст → «Комментарий» → «Отправить в тред». В PDF — кнопка Comment.</p>
    </Section>
  );
}

function Dates({ app }: { app: ApplicationView }) {
  if (!app.dates.length && !app.deadline) return null;
  const items = [...app.dates].sort((a, b) => dayOf(a.start).localeCompare(dayOf(b.start)));
  return (
    <Section title="Даты">
      <ul className="space-y-1 text-sm">
        {app.deadline ? (
          <li className={deadlineTone(app.daysLeft)}>
            {shortDate(app.deadline)} — дедлайн{app.deadlineNote ? ` (${app.deadlineNote})` : ""}
            {app.deadlineEventId ? <span className="ml-1 text-xs text-muted-foreground">· в календаре</span> : null}
          </li>
        ) : null}
        {items.map((item) => (
          <li key={item.id}>
            {whenText(item.start)} — {DATE_KIND_LABEL[item.kind]}: {item.title}
            {item.place ? (
              /^https?:/.test(item.place) ? (
                <UrlLink href={item.place} className="ml-1 text-xs text-muted-foreground hover:underline">
                  ссылка ↗
                </UrlLink>
              ) : (
                <span className="ml-1 text-xs text-muted-foreground">· {item.place}</span>
              )
            ) : null}
            {item.calendarEventId ? <span className="ml-1 text-xs text-muted-foreground">· в календаре</span> : null}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Mail({ app }: { app: ApplicationView }) {
  if (!app.mail.length) return app.mailQuery ? <p className="text-xs text-muted-foreground">Gmail: писем по «{app.mailQuery}» пока нет.</p> : null;
  return (
    <Section title="Почта по заявке">
      <ul className="space-y-1.5 text-sm">
        {app.mail.slice(0, 8).map((mail) => (
          <li key={mail.id}>
            <UrlLink href={`https://mail.google.com/mail/u/0/#all/${mail.threadId}`} className="font-medium hover:underline">
              {mail.subject || "(без темы)"}
            </UrlLink>
            <div className="text-xs text-muted-foreground">
              {shortDate(mail.date.slice(0, 10))} · {mail.from}
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

// --- Рефералы -------------------------------------------------------------------------------

export function ReferralsTab({ threadId }: ExperimentalThreadTabProps) {
  const { view, error, rpc, setError } = useThreadView(threadId);
  const [notice, setNotice] = useState<string | null>(null);
  if (!view) return <Empty>{error ?? "Загрузка…"}</Empty>;
  if (!view.app) return <NotLinked error={error} />;
  const app = view.app;
  const report = (cause: unknown) => setError(errorText(cause));
  const counts = app.referrals;
  return (
    <div className="ap-root h-full overflow-y-auto px-4 py-3">
      <style>{PALETTE_CSS}</style>
      <div className="mb-3 text-sm">
        <span className="font-medium">{app.company}</span>
        <span className="text-muted-foreground">
          {" "}
          · написано {counts.sent}/{counts.total} · ответили {counts.replied}
          {counts.referred ? ` · реферал ✓ ${counts.referred}` : ""}
        </span>
      </div>
      {error ? <p className="mb-2 text-xs text-destructive">{error}</p> : null}
      {notice ? <p className="mb-2 text-xs text-muted-foreground">{notice}</p> : null}
      {app.contacts.length === 0 ? <p className="mb-4 text-sm text-muted-foreground">Пока никого. Агент добавляет людей на шаге «Найти людей для реферала», или добавьте сами ниже.</p> : null}
      <div className="space-y-3">
        {app.contacts.map((contact) => (
          <ContactCard key={contact.id} app={app} contact={contact} view={view} rpc={rpc} report={report} onNotice={setNotice} />
        ))}
      </div>
      <AddContact app={app} rpc={rpc} report={report} />
      <p className="mt-4 text-xs text-muted-foreground">
        Ответы в Telegram и Gmail проверяются каждые 20 минут: статус меняется сам, ответ приходит в тред и в Telegram. Черновик, который вы отправили, сам становится «Отправлено». LinkedIn отмечайте вручную.
      </p>
    </div>
  );
}

function ContactCard({ app, contact, view, rpc, report, onNotice }: { app: ApplicationView; contact: Contact; view: ThreadView; rpc: Rpc; report: (cause: unknown) => void; onNotice: (text: string) => void }) {
  const [message, setMessage] = useState(contact.message ?? "");
  const [subject, setSubject] = useState(`${app.role} at ${app.company}`);
  const [chatQuery, setChatQuery] = useState(contact.name);
  const [chats, setChats] = useState<Array<{ id: number; title: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setMessage(contact.message ?? ""), [contact.message]);
  const due = app.followUps.includes(contact.id);
  const put = (patch: Partial<Omit<Contact, "id" | "updatedAt">>) => rpc.call("contactPut", { id: app.id, contactId: contact.id, patch }).catch(report);
  const saveMessage = () => (message !== (contact.message ?? "") ? put({ message }) : Promise.resolve());
  const run = (body: () => Promise<unknown>) => {
    setBusy(true);
    body()
      .catch(report)
      .finally(() => setBusy(false));
  };
  const tgLink = contact.handle ? telegramLink(contact.handle) : null;

  return (
    <div className={cn("rounded-lg border border-border p-3", due && "border-[var(--ap-interview)]")}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{contact.name}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{CHANNEL_LABEL[contact.channel]}</span>
        <span className="flex-1" />
        <select className="bg-transparent text-xs" value={contact.status} onChange={(event) => void put({ status: event.target.value as ContactStatus })} aria-label="Статус">
          {CONTACT_STATUSES.map((status) => (
            <option key={status} value={status}>
              {CONTACT_STATUS_LABEL[status]}
            </option>
          ))}
        </select>
      </div>
      {contact.about ? <div className="mt-0.5 text-xs text-muted-foreground">{contact.about}</div> : null}
      <div className="mt-1 text-xs text-muted-foreground">
        {[contact.handle, contact.sentAt ? `написал ${shortDate(contact.sentAt.slice(0, 10))}` : null, contact.followUpAt && contact.status === "sent" ? `напомнить ${shortDate(contact.followUpAt)}` : null, due ? "пора напомнить" : null].filter(Boolean).join(" · ")}
      </div>
      {contact.reply ? <blockquote className="mt-2 border-l-2 border-border pl-2 text-xs">{contact.reply}</blockquote> : null}
      <textarea className={cn(textareaClass, "mt-2 min-h-24")} placeholder="Текст сообщения" value={message} onChange={(event) => setMessage(event.target.value)} onBlur={() => void saveMessage()} />
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {contact.channel === "telegram" ? (
          contact.tgChatId ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !message.trim() || !view.telegram}
              onClick={() =>
                run(async () => {
                  await saveMessage();
                  const result = await rpc.call("tgDraft", { id: app.id, contactId: contact.id });
                  onNotice(`Черновик лежит в чате «${result.chat}» в вашем Telegram. Отправьте его оттуда.`);
                })
              }
            >
              <Icon name="MessageSquare" className="size-4" />
              Черновик в Telegram
            </Button>
          ) : (
            <span className="inline-flex items-center gap-1">
              <Input className="h-8 w-40" value={chatQuery} onChange={(event) => setChatQuery(event.target.value)} placeholder="Имя чата" />
              <Button size="sm" variant="outline" disabled={busy || !view.telegram} onClick={() => run(async () => setChats(await rpc.call("tgChats", { query: chatQuery })))}>
                Найти чат
              </Button>
            </span>
          )
        ) : null}
        {contact.channel === "email" ? (
          <span className="inline-flex flex-wrap items-center gap-1">
            <Input className="h-8 w-56" value={subject} onChange={(event) => setSubject(event.target.value)} placeholder="Тема письма" />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !message.trim() || !view.google.connected}
              aria-label={view.google.connected ? "Черновик в Gmail" : "Черновик в Gmail: сначала подключите Google на странице Applications → Настройки"}
              onClick={() =>
                run(async () => {
                  await saveMessage();
                  await rpc.call("gmailDraft", { id: app.id, contactId: contact.id, subject });
                  onNotice("Черновик письма лежит в Gmail → Черновики. Отправьте его оттуда.");
                })
              }
            >
              Черновик в Gmail
            </Button>
          </span>
        ) : null}
        {contact.channel === "linkedin" || contact.channel === "other" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!message.trim()}
            onClick={() => void experimental_copyToClipboard({ text: message }).then((copied) => onNotice(copied ? "Текст скопирован." : "Не удалось скопировать."))}
          >
            Скопировать текст
          </Button>
        ) : null}
        {contact.channel === "linkedin" && contact.handle && /^https?:/.test(contact.handle) ? (
          <UrlLink href={contact.handle} className="text-xs hover:underline">
            Открыть профиль ↗
          </UrlLink>
        ) : null}
        {tgLink ? (
          <UrlLink href={tgLink} className="text-xs hover:underline">
            t.me ↗
          </UrlLink>
        ) : null}
        <span className="flex-1" />
        {contact.status === "todo" || contact.status === "draft" ? (
          <Button size="sm" variant="ghost" onClick={() => void put({ status: "sent" })}>
            Отправил
          </Button>
        ) : null}
        {contact.status === "sent" || contact.status === "silent" ? (
          <Button size="sm" variant="ghost" onClick={() => void put({ status: "replied" })}>
            Ответил
          </Button>
        ) : null}
        {contact.status === "replied" ? (
          <Button size="sm" variant="ghost" onClick={() => void put({ status: "referred" })}>
            Дал реферал ✓
          </Button>
        ) : null}
      </div>
      {chats ? (
        <div className="mt-2 rounded border border-border p-2">
          {chats.length === 0 ? (
            <p className="text-xs text-muted-foreground">Личных чатов с таким именем нет. Если переписки ещё не было, начните её в Telegram (ссылка t.me), потом найдите чат снова.</p>
          ) : (
            <ul className="space-y-1">
              {chats.map((chat) => (
                <li key={chat.id}>
                  <button
                    type="button"
                    className="text-sm hover:underline"
                    onClick={() => {
                      setChats(null);
                      void put({ tgChatId: chat.id });
                    }}
                  >
                    {chat.title}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

function telegramLink(handle: string): string | null {
  const match = /^(?:@|https?:\/\/t\.me\/)([A-Za-z0-9_]{4,})$/.exec(handle.trim());
  return match ? `https://t.me/${match[1]}` : null;
}

function AddContact({ app, rpc, report }: { app: ApplicationView; rpc: Rpc; report: (cause: unknown) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [channel, setChannel] = useState<Channel>("telegram");
  const [handle, setHandle] = useState("");
  const [about, setAbout] = useState("");
  if (!open)
    return (
      <Button size="sm" variant="ghost" className="mt-3" onClick={() => setOpen(true)}>
        <Icon name="Plus" className="size-4" />
        Добавить человека
      </Button>
    );
  return (
    <div className="mt-3 rounded-lg border border-dashed border-border p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <Input placeholder="Имя" value={name} onChange={(event) => setName(event.target.value)} autoFocus />
        <select className={selectClass} value={channel} onChange={(event) => setChannel(event.target.value as Channel)} aria-label="Канал">
          {CHANNELS.map((item) => (
            <option key={item} value={item}>
              {CHANNEL_LABEL[item]}
            </option>
          ))}
        </select>
        <Input placeholder={channel === "email" ? "Адрес" : channel === "linkedin" ? "Ссылка на профиль" : "@username"} value={handle} onChange={(event) => setHandle(event.target.value)} />
        <Input placeholder="Кто это (команда, откуда знакомы)" value={about} onChange={(event) => setAbout(event.target.value)} />
      </div>
      <div className="mt-2 flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Отмена
        </Button>
        <Button
          size="sm"
          disabled={!name.trim()}
          onClick={() =>
            void rpc
              .call("contactPut", { id: app.id, patch: { name, channel, handle: handle || undefined, about: about || undefined } })
              .then(() => {
                setOpen(false);
                setName("");
                setHandle("");
                setAbout("");
              }, report)
          }
        >
          Добавить
        </Button>
      </div>
    </div>
  );
}
