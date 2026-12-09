// The Applications page: every application with filters, the funnel, openings
// from career pages, and the settings of Google, the watch and the digest.
import { useCallback, useMemo, useState } from "react";
import { UrlLink, useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { Snapshot } from "../../server";
import {
  KIND_LABEL,
  KINDS,
  matches,
  OPEN_STAGES,
  relativeDays,
  shortDate,
  STAGE_LABEL,
  STAGES,
  type ApplicationView,
  type Filter,
  type Kind,
  type Opening,
  type Stage,
} from "../model";
import { ago, Bar, Chip, deadlineTone, Empty, errorText, PAGE_PATH, PALETTE_CSS, Section, selectClass, StageBadge, StageDot, stageColor, useSnapshot, type Rpc } from "./common";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

const TABS = [
  { id: "", title: "Заявки" },
  { id: "funnel", title: "Воронка" },
  { id: "openings", title: "Вакансии" },
  { id: "settings", title: "Настройки" },
] as const;

const FILTERS_KEY = "bb-applications:filters";
const DEADLINE_WINDOWS = [
  { days: undefined, label: "Любой дедлайн" },
  { days: 7, label: "≤ 7 дней" },
  { days: 14, label: "≤ 14 дней" },
  { days: 30, label: "≤ 30 дней" },
] as const;

interface Filters {
  stages: Stage[];
  kinds: Kind[];
  deadlineDays?: number;
  open: boolean;
  search: string;
}
const NO_FILTERS: Filters = { stages: [], kinds: [], open: true, search: "" };

function useFilters(): [Filters, (patch: Partial<Filters>) => void] {
  const [filters, setFilters] = useState<Filters>(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(FILTERS_KEY) ?? "null") as Partial<Filters> | null;
      return stored ? { ...NO_FILTERS, ...stored, search: "" } : NO_FILTERS;
    } catch {
      return NO_FILTERS;
    }
  });
  const update = useCallback((patch: Partial<Filters>) => {
    setFilters((current) => {
      const next = { ...current, ...patch };
      try {
        window.localStorage.setItem(FILTERS_KEY, JSON.stringify({ ...next, search: "" }));
      } catch {
        // private mode
      }
      return next;
    });
  }, []);
  return [filters, update];
}

export function ApplicationsPage({ subPath }: PluginNavPanelProps) {
  const nav = useBbNavigate();
  const { snapshot, error, setError, rpc } = useSnapshot();
  const tab = subPath.split("/")[0] ?? "";
  const [creating, setCreating] = useState(false);
  const report = useCallback((cause: unknown) => setError(errorText(cause)), [setError]);
  const counts: Record<string, number | null> = {
    "": snapshot ? snapshot.apps.filter((app) => OPEN_STAGES.has(app.stage)).length : null,
    openings: snapshot ? snapshot.openings.filter((opening) => opening.state === "new").length : null,
  };

  return (
    <div className="ap-root flex h-full min-h-0 flex-col">
      <style>{PALETTE_CSS}</style>
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-3 pt-2">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => nav.toPluginPanel(PAGE_PATH, { subPath: item.id })}
            className={cn("-mb-px shrink-0 whitespace-nowrap border-b-2 border-transparent px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground", tab === item.id && "border-foreground text-foreground")}
          >
            {item.title}
            {counts[item.id] ? <span className="ml-1.5 text-xs text-muted-foreground">{counts[item.id]}</span> : null}
          </button>
        ))}
        <span className="flex-1" />
        <Button size="sm" className="mb-1 shrink-0" onClick={() => setCreating((value) => !value)}>
          <Icon name="Plus" className="size-4" />
          Новая заявка
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-4 py-4">
          {error ? (
            <p role="alert" className="mb-3 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {creating ? <NewApplication rpc={rpc} report={report} onDone={(threadId) => { setCreating(false); if (threadId) nav.toThread(threadId); }} onCancel={() => setCreating(false)} /> : null}
          {!snapshot ? (
            error ? null : <Empty>Загрузка…</Empty>
          ) : tab === "funnel" ? (
            <FunnelView snapshot={snapshot} />
          ) : tab === "openings" ? (
            <Openings snapshot={snapshot} rpc={rpc} report={report} />
          ) : tab === "settings" ? (
            <Settings snapshot={snapshot} rpc={rpc} report={report} />
          ) : (
            <ApplicationsTable snapshot={snapshot} rpc={rpc} report={report} />
          )}
        </div>
      </div>
    </div>
  );
}

// --- new application ----------------------------------------------------------------

function NewApplication({ rpc, report, onDone, onCancel, initial }: { rpc: Rpc; report: (cause: unknown) => void; onDone: (threadId: string | null) => void; onCancel: () => void; initial?: Partial<{ company: string; role: string; url: string; openingKey: string }> }) {
  const [company, setCompany] = useState(initial?.company ?? "");
  const [role, setRole] = useState(initial?.role ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [kind, setKind] = useState<Kind>("internship");
  const [deadline, setDeadline] = useState("");
  const [thread, setThread] = useState(true);
  const [busy, setBusy] = useState(false);
  const submit = () => {
    if (!company.trim() || !role.trim()) return;
    setBusy(true);
    rpc
      .call("create", { company, role, url: url || undefined, kind, deadline: deadline || undefined, thread, openingKey: initial?.openingKey })
      .then((result) => onDone(result.threadId), report)
      .finally(() => setBusy(false));
  };
  return (
    <div className="mb-5 rounded-lg border border-border p-3">
      <div className="mb-2 text-sm font-medium">Новая заявка</div>
      <div className="grid gap-2 sm:grid-cols-2">
        <Input placeholder="Компания или лаборатория" value={company} onChange={(event) => setCompany(event.target.value)} autoFocus />
        <Input placeholder="Позиция, как в вакансии" value={role} onChange={(event) => setRole(event.target.value)} />
        <Input placeholder="Ссылка на вакансию" value={url} onChange={(event) => setUrl(event.target.value)} className="sm:col-span-2" />
        <select className={selectClass} value={kind} onChange={(event) => setKind(event.target.value as Kind)} aria-label="Тип позиции">
          {KINDS.map((item) => (
            <option key={item} value={item}>
              {KIND_LABEL[item]}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          Дедлайн
          <input type="date" className={selectClass} value={deadline} onChange={(event) => setDeadline(event.target.value)} />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={thread} onChange={(event) => setThread(event.target.checked)} />
          Создать тред (worktree репо docs, навык job-application)
        </label>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Отмена
        </Button>
        <Button size="sm" disabled={busy || !company.trim() || !role.trim()} onClick={submit}>
          {busy ? "Создаю…" : "Создать"}
        </Button>
      </div>
    </div>
  );
}

// --- table ---------------------------------------------------------------------------

function ApplicationsTable({ snapshot, rpc, report }: { snapshot: Snapshot; rpc: Rpc; report: (cause: unknown) => void }) {
  const nav = useBbNavigate();
  const [filters, setFilters] = useFilters();
  const filter: Filter = { stages: filters.stages, kinds: filters.kinds, deadlineDays: filters.deadlineDays, open: filters.open && filters.stages.length === 0, search: filters.search };
  const shown = snapshot.apps.filter((app) => matches(app, filter));
  const toggle = <T,>(list: T[], value: T) => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
  const kindsInUse = KINDS.filter((kind) => snapshot.apps.some((app) => app.kind === kind));

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative">
          <Icon name="Search" className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input className="h-8 w-52 pl-7" placeholder="Компания, позиция, человек" value={filters.search} onChange={(event) => setFilters({ search: event.target.value })} />
        </div>
        <select className={selectClass} value={filters.deadlineDays ?? ""} onChange={(event) => setFilters({ deadlineDays: event.target.value ? Number(event.target.value) : undefined })} aria-label="Дедлайн">
          {DEADLINE_WINDOWS.map((item) => (
            <option key={item.label} value={item.days ?? ""}>
              {item.label}
            </option>
          ))}
        </select>
        <Chip active={filters.open && filters.stages.length === 0} onClick={() => setFilters({ open: !filters.open, stages: [] })}>
          Только открытые
        </Chip>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        {STAGES.map((stage) => {
          const count = snapshot.apps.filter((app) => app.stage === stage).length;
          return (
            <Chip key={stage} active={filters.stages.includes(stage)} onClick={() => setFilters({ stages: toggle(filters.stages, stage) })}>
              <StageDot stage={stage} />
              {STAGE_LABEL[stage]}
              {count ? <span className="opacity-70">{count}</span> : null}
            </Chip>
          );
        })}
      </div>
      {kindsInUse.length > 1 ? (
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {kindsInUse.map((kind) => (
            <Chip key={kind} active={filters.kinds.includes(kind)} onClick={() => setFilters({ kinds: toggle(filters.kinds, kind) })}>
              {KIND_LABEL[kind]}
            </Chip>
          ))}
        </div>
      ) : null}

      {shown.length === 0 ? (
        <Empty>{snapshot.apps.length ? "Под фильтр ничего не попало." : "Заявок пока нет. «Новая заявка» вверху или `bb applications new`."}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-normal">Заявка</th>
                <th className="py-2 pr-3 font-normal">Стадия</th>
                <th className="py-2 pr-3 font-normal">Дедлайн</th>
                <th className="py-2 pr-3 font-normal">План</th>
                <th className="py-2 pr-3 font-normal">Рефералы</th>
                <th className="py-2 font-normal">Дальше</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((app) => (
                <Row
                  key={app.id}
                  app={app}
                  onOpen={() => app.threadId && nav.toThread(app.threadId)}
                  onStart={() => void rpc.call("startThread", { id: app.id }).then((result) => nav.toThread(result.threadId), report)}
                  onStage={(stage) => void rpc.call("update", { id: app.id, patch: { stage } }).catch(report)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Row({ app, onOpen, onStart, onStage }: { app: ApplicationView; onOpen: () => void; onStart: () => void; onStage: (stage: Stage) => void }) {
  return (
    <tr className="border-b border-border/60 align-top hover:bg-state-hover">
      <td className="py-2 pr-3">
        <button type="button" onClick={onOpen} disabled={!app.threadId} className="text-left disabled:cursor-default">
          <div className="font-medium leading-snug">{app.company}</div>
          <div className="text-xs text-muted-foreground">
            {app.role} · {KIND_LABEL[app.kind]}
            {app.location ? ` · ${app.location}` : ""}
          </div>
        </button>
        <div className="flex gap-3">
          {app.url ? (
            <UrlLink href={app.url} className="text-xs text-muted-foreground hover:underline">
              вакансия ↗
            </UrlLink>
          ) : null}
          {!app.threadId ? (
            <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={onStart}>
              создать тред
            </button>
          ) : null}
        </div>
      </td>
      <td className="py-2 pr-3">
        <label className="inline-flex items-center gap-1.5">
          <StageDot stage={app.stage} />
          <select className="bg-transparent text-xs" value={app.stage} onChange={(event) => onStage(event.target.value as Stage)} aria-label="Стадия">
            {STAGES.map((stage) => (
              <option key={stage} value={stage}>
                {STAGE_LABEL[stage]}
              </option>
            ))}
          </select>
        </label>
      </td>
      <td className={cn("whitespace-nowrap py-2 pr-3 text-xs", deadlineTone(app.daysLeft))}>
        {app.deadline ? (
          <>
            {shortDate(app.deadline)}
            {app.daysLeft !== null ? <div>{relativeDays(app.daysLeft)}</div> : null}
          </>
        ) : (
          "—"
        )}
      </td>
      <td className="py-2 pr-3">{app.progress ? <Bar done={app.progress.done} total={app.progress.total} /> : <span className="text-xs text-muted-foreground">—</span>}</td>
      <td className="whitespace-nowrap py-2 pr-3 text-xs">
        {app.referrals.total ? (
          <span title="написано / всего · ответили · дали реферал">
            {app.referrals.sent}/{app.referrals.total} · {app.referrals.replied} отв.{app.referrals.referred ? ` · ${app.referrals.referred} ✓` : ""}
          </span>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
      <td className="py-2 text-xs">{app.next || <span className="text-muted-foreground">—</span>}</td>
    </tr>
  );
}

// --- funnel ------------------------------------------------------------------------------

function FunnelView({ snapshot }: { snapshot: Snapshot }) {
  const { funnel } = snapshot;
  const max = Math.max(1, funnel.steps[0]?.count ?? 1);
  const byStage = STAGES.map((stage) => ({ stage, count: snapshot.apps.filter((app) => app.stage === stage).length }));
  return (
    <div>
      <Section title="Воронка">
        {funnel.steps[0]?.count ? (
          <div className="space-y-2">
            {funnel.steps.map((step, index) => {
              const previous = index > 0 ? funnel.steps[index - 1]!.count : null;
              const rate = previous ? Math.round((step.count / previous) * 100) : null;
              return (
                <div key={step.id} className="flex items-center gap-3">
                  <span className="w-20 shrink-0 text-sm">{step.label}</span>
                  <span className="relative h-6 flex-1 overflow-hidden rounded bg-muted">
                    <span className="absolute inset-y-0 left-0 rounded bg-foreground/70" style={{ width: `${(step.count / max) * 100}%` }} />
                  </span>
                  <span className="w-10 shrink-0 text-right text-sm tabular-nums">{step.count}</span>
                  <span className="w-24 shrink-0 text-xs text-muted-foreground">{rate !== null ? `${rate}% от пред.` : ""}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <Empty>Пока нечего считать.</Empty>
        )}
        <p className="mt-3 text-xs text-muted-foreground">
          Отказ после интервью считается в шаге «Интервью». Сейчас открыто {funnel.open}, отказов {funnel.rejected}, отозвано {funnel.withdrawn}.
        </p>
      </Section>
      <Section title="По стадиям">
        <div className="flex flex-wrap gap-2">
          {byStage.map(({ stage, count }) => (
            <div key={stage} className="min-w-28 rounded-lg border border-border px-3 py-2" style={{ borderLeft: `3px solid ${stageColor(stage)}` }}>
              <div className="text-xs text-muted-foreground">{STAGE_LABEL[stage]}</div>
              <div className="text-lg tabular-nums">{count}</div>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

// --- openings ----------------------------------------------------------------------------

function Openings({ snapshot, rpc, report }: { snapshot: Snapshot; rpc: Rpc; report: (cause: unknown) => void }) {
  const nav = useBbNavigate();
  const [applying, setApplying] = useState<Opening | null>(null);
  const [showSeen, setShowSeen] = useState(false);
  const last = snapshot.config.lastCareers;
  const list = snapshot.openings.filter((opening) => (showSeen ? opening.state !== "new" : opening.state === "new"));
  const byCompany = useMemo(() => {
    const groups = new Map<string, Opening[]>();
    for (const opening of list) groups.set(opening.company, [...(groups.get(opening.company) ?? []), opening]);
    return [...groups];
  }, [list]);
  const setState = (key: string, state: Opening["state"]) => void rpc.call("openingState", { key, state }).catch(report);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{last ? `Проверено ${ago(last.at)}: ${last.found} подходящих, ${last.added} новых` : "Сайты ещё не проверялись"}</span>
        <span className="flex-1" />
        <Chip active={showSeen} onClick={() => setShowSeen((value) => !value)}>
          Просмотренные и поданные
        </Chip>
        <Button variant="ghost" size="sm" onClick={() => void rpc.call("refreshCareers", {}).catch(report)}>
          <Icon name="ArrowReloadHorizontal" className="size-4" />
          Проверить сейчас
        </Button>
      </div>
      {last?.errors.length ? <p className="mb-3 text-xs text-destructive">{last.errors.join(" · ")}</p> : null}
      {applying ? (
        <NewApplication
          rpc={rpc}
          report={report}
          initial={{ company: applying.company, role: applying.title, url: applying.url, openingKey: applying.key }}
          onCancel={() => setApplying(null)}
          onDone={(threadId) => {
            setApplying(null);
            if (threadId) nav.toThread(threadId);
          }}
        />
      ) : null}
      {byCompany.length === 0 ? (
        <Empty>{showSeen ? "Пусто." : "Новых вакансий нет. Источники и ключевые слова — во вкладке «Настройки»."}</Empty>
      ) : (
        byCompany.map(([company, items]) => (
          <Section key={company} title={company}>
            <ul className="divide-y divide-border/60">
              {items.map((opening) => (
                <li key={opening.key} className="flex flex-wrap items-start gap-2 py-2">
                  <div className="min-w-0 flex-1">
                    <UrlLink href={opening.url} className="text-sm font-medium leading-snug hover:underline">
                      {opening.title}
                    </UrlLink>
                    <div className="text-xs text-muted-foreground">
                      {[opening.location, opening.team, opening.publishedAt ? `опубликовано ${shortDate(opening.publishedAt.slice(0, 10))}` : null, `найдено ${ago(opening.firstSeen)}`].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  {opening.state === "applied" ? (
                    <span className="text-xs text-muted-foreground">заявка создана</span>
                  ) : (
                    <div className="flex shrink-0 gap-1">
                      <Button size="sm" variant="outline" onClick={() => setApplying(opening)}>
                        Подать
                      </Button>
                      {opening.state === "new" ? (
                        <Button size="sm" variant="ghost" onClick={() => setState(opening.key, "seen")}>
                          Просмотрено
                        </Button>
                      ) : (
                        <Button size="sm" variant="ghost" onClick={() => setState(opening.key, "new")}>
                          Вернуть
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" aria-label="Скрыть" onClick={() => setState(opening.key, "hidden")}>
                        <Icon name="X" className="size-4" />
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </Section>
        ))
      )}
    </div>
  );
}

// --- settings --------------------------------------------------------------------------------

function Settings({ snapshot, rpc, report }: { snapshot: Snapshot; rpc: Rpc; report: (cause: unknown) => void }) {
  const { google, config } = snapshot;
  const redirectUri = `${window.location.origin}${google.callbackPath}`;
  const [checking, setChecking] = useState(false);
  const connect = () => {
    rpc.call("googleAuthUrl", { origin: window.location.origin }).then((result) => {
      window.open(result.url, "_blank", "noopener");
    }, report);
  };
  return (
    <div className="max-w-3xl">
      <Section title="Google: Gmail и Calendar">
        {google.connected ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span>Подключён: {google.email ?? "аккаунт без адреса"}</span>
            <Button size="sm" variant="ghost" onClick={() => void rpc.call("googleDisconnect", {}).catch(report)}>
              Отключить
            </Button>
          </div>
        ) : google.configured ? (
          <div className="space-y-2 text-sm">
            <p>OAuth-клиент найден. В клиенте должен быть разрешён redirect URI:</p>
            <code className="block break-all rounded bg-muted px-2 py-1 text-xs">{redirectUri}</code>
            <Button size="sm" onClick={connect}>
              Подключить Google
            </Button>
          </div>
        ) : (
          <div className="space-y-2 text-sm">
            <p>
              Нет OAuth-клиента в <code className="text-xs">{google.envFile}</code>. Его кладёт агент через <code className="text-xs">bb secret request</code>; redirect URI для клиента:
            </p>
            <code className="block break-all rounded bg-muted px-2 py-1 text-xs">{redirectUri}</code>
          </div>
        )}
        {google.error ? <p className="mt-2 text-xs text-destructive">Последняя ошибка: {google.error}</p> : null}
      </Section>
      <Section
        title="Мониторинг ответов"
        aside={
          <Button
            size="sm"
            variant="ghost"
            disabled={checking}
            onClick={() => {
              setChecking(true);
              rpc
                .call("runWatch", {})
                .catch(report)
                .finally(() => setChecking(false));
            }}
          >
            <Icon name="ArrowReloadHorizontal" className={cn("size-4", checking && "animate-spin")} />
            Проверить сейчас
          </Button>
        }
      >
        <p className="text-sm">Каждые 20 минут: Telegram (чаты контактов) и Gmail (письма от контактов и по поиску заявки). Ответ приходит в тред заявки и в Telegram.</p>
        {config.lastWatch ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {ago(config.lastWatch.at)}: Telegram — {config.lastWatch.telegram}; Gmail — {config.lastWatch.gmail}
          </p>
        ) : null}
      </Section>
      <Section title="Дайджест в Telegram">
        <p className="text-sm">
          Каждый день в {config.digestHour}:00 по Берлину: интервью сегодня и завтра, дедлайны на неделю, кому напомнить (нет ответа {config.followUpDays} дн), заявки без движения {config.staleDays} дн, новые вакансии.
        </p>
        <p className="mt-1 text-xs text-muted-foreground">{config.lastDigest ? `Последний: ${ago(config.lastDigest)}` : "Ещё не отправлялся"}. Менять: `bb applications config`.</p>
      </Section>
      <Section title="Вакансии: источники">
        <ul className="text-sm">
          {config.sources.map((source) => (
            <li key={`${source.kind}:${source.slug}`}>
              {source.company} <span className="text-xs text-muted-foreground">— {source.kind}: {source.slug}</span>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">Нужно одно из слов: {config.keywords.join(", ")}; и одна из тем: {config.topics.join(", ") || "любая"}. Отбрасываются: {config.exclude.join(", ")}.</p>
        <p className="mt-1 text-xs text-muted-foreground">Менять: `bb applications source add|remove`, `bb applications config --keywords …`.</p>
      </Section>
      <Section title="Стадии">
        <div className="flex flex-wrap gap-3">
          {STAGES.map((stage) => (
            <StageBadge key={stage} stage={stage} />
          ))}
        </div>
      </Section>
    </div>
  );
}
