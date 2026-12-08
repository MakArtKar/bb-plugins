import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { definePluginApp, useRpc, useRealtime, useSettings } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './server';
import { RussianDOM } from './dom';
import { languageStore } from './language';

const ICON = 'russian-full-language';
const FOOTER_LABEL = 'Interface language (RU/EN)';

/**
 * Experimental hooks that only some bb builds have (the people hooks exist in
 * the multiplayer fork). Read them from the plugin runtime so the bundle also
 * loads where they are missing; the lookup result never changes at runtime,
 * so hook order stays stable.
 */
type Person = { id: string; displayName: string };
type PeopleState = { people?: readonly Person[] };
type SidebarState = {
  threads?: readonly { title: string | null; titleFallback?: string | null; displayTitle?: string }[];
  projects?: readonly { name: string; isPersonal?: boolean }[];
  sections?: readonly { name: string }[];
  experimental_hosts?: readonly { name: string }[];
};
function runtimeHook<T>(name: string, fallback: () => T): () => T {
  const app = (globalThis as { __bbPluginRuntime?: { pluginSdkApp?: Record<string, unknown> } }).__bbPluginRuntime?.pluginSdkApp;
  const hook = app?.[name];
  return typeof hook === 'function' ? hook as () => T : fallback;
}
const noPerson = () => null;
const noPeople = (): PeopleState => ({});
const noSidebar = (): SidebarState => ({});

let engine: RussianDOM | null = null;
let attach: (() => void) | null = null;
let clientNames: string[] = [];

function Bridge() {
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const useCurrentPerson = useMemo(() => runtimeHook<Person | null>('experimental_useCurrentPerson', noPerson), []);
  const usePeople = useMemo(() => runtimeHook<PeopleState>('experimental_usePeople', noPeople), []);
  const useSidebarThreads = useMemo(() => runtimeHook<SidebarState>('experimental_useSidebarThreads', noSidebar), []);
  const person = useCurrentPerson();
  const people = usePeople();
  const sidebar = useSidebarThreads();
  const personId = person?.id ?? null;

  const connect = useCallback(() => {
    void engine?.connect({ bootstrap: () => rpc.call('bootstrap'), translate: texts => rpc.call('translate', { texts }), report: stats => rpc.call('report', stats) });
  }, [rpc]);
  useEffect(() => { attach = connect; connect(); return () => { if (attach === connect) attach = null; }; }, [connect]);
  useEffect(() => { void engine?.configure(); }, [settings.values]);
  useRealtime('configuration', connect);

  // Thread titles, people and sections are user content: never replace them.
  const names = useMemo(() => {
    const out: string[] = [];
    for (const t of sidebar.threads ?? []) { if (t.displayTitle) out.push(t.displayTitle); if (t.title) out.push(t.title); if (t.titleFallback) out.push(t.titleFallback); }
    for (const p of sidebar.projects ?? []) if (!p.isPersonal) out.push(p.name);
    for (const s of sidebar.sections ?? []) out.push(s.name);
    for (const h of sidebar.experimental_hosts ?? []) out.push(h.name);
    for (const p of people.people ?? []) out.push(p.displayName);
    return out;
  }, [sidebar, people]);
  useEffect(() => { clientNames = names; engine?.setClientNames(names); }, [names]);

  // The saved choice of the person using this window wins over this browser's.
  useEffect(() => {
    let cancelled = false;
    rpc.call('getLanguage', { personId }).then(result => { if (!cancelled && result.language) languageStore.set(result.language, 'server'); }, () => {});
    return () => { cancelled = true; };
  }, [rpc, personId]);
  useEffect(() => languageStore.subscribe(source => {
    if (source === 'user') void rpc.call('setLanguage', { language: languageStore.get(), personId }).catch(() => {});
  }), [rpc, personId]);
  return null;
}

/** The footer button shows the current language as a small "RU"/"EN" badge. */
function LanguageGlyph({ className }: { className?: string }) {
  const language = useSyncExternalStore(languageStore.subscribe, languageStore.get, languageStore.get);
  // An <svg> is outside the translator's reach; data-bb-russian-skip documents it.
  return <svg viewBox="0 0 16 16" className={className} aria-hidden="true" data-bb-russian-skip="" focusable="false">
    <rect x="0.75" y="2.75" width="14.5" height="10.5" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <text x="8" y="10.6" textAnchor="middle" fontSize="7.2" fontWeight="700" fill="currentColor" style={{ fontFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif', letterSpacing: '0.02em' }}>{language === 'ru' ? 'RU' : 'EN'}</text>
  </svg>;
}

type Status = { enabled: boolean; online: boolean; dictionary: number; patterns: number; cached: number; lastError: string | null };
function RussianSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [local, setLocal] = useState(engine?.getStats());
  const language = useSyncExternalStore(languageStore.subscribe, languageStore.get, languageStore.get);
  const reload = useCallback(() => {
    rpc.call('status').then(value => { setStatus(value); setError(null); }, () => setError('Не удалось получить состояние. Проверьте соединение с BB.'));
  }, [rpc]);
  useEffect(() => { reload(); const timer = setInterval(reload, 10000); return () => clearInterval(timer); }, [reload]);
  useEffect(() => engine?.subscribe(() => setLocal(engine?.getStats())), []);
  useRealtime('configuration', reload);
  return <div className="russian-settings" data-bb-russian-skip="">
    <p className="russian-lead">Весь интерфейс BB — на русском: кнопки, меню, вкладки, подсказки, настройки и описания. Названия продуктов и моделей, команды, пути и код остаются оригинальными. Переписка, код и названия тредов не меняются.</p>
    <div className="russian-language" role="group" aria-label="Язык интерфейса">
      <span>Язык интерфейса:</span>
      <button type="button" aria-pressed={language === 'ru'} onClick={() => languageStore.set('ru', 'user')}>RU</button>
      <button type="button" aria-pressed={language === 'en'} onClick={() => languageStore.set('en', 'user')}>EN</button>
    </div>
    <div role="status" aria-live="polite" className="russian-status">
      {status ? <><strong>{!status.enabled ? 'Русификация выключена' : language === 'ru' ? 'Русификация включена' : 'Сейчас выбран английский'}</strong>
        <dl><div><dt>Словарь</dt><dd>{status.dictionary} строк</dd></div><div><dt>Шаблоны</dt><dd>{status.patterns}</dd></div><div><dt>Сохранённые переводы</dt><dd>{status.cached}</dd></div>
        <div><dt>В этом окне</dt><dd>{local?.translated ?? 0} замен</dd></div></dl></> : 'Проверка состояния…'}
    </div>
    {error && <p role="alert">{error}</p>}
    {status?.lastError && <p role="alert">{status.lastError}</p>}
    <p>Кнопка RU/EN в нижней панели сайдбара переключает язык сразу и без перезагрузки. Выбор сохраняется для каждого участника (в многопользовательском bb) и в этом браузере.</p>
    <p>{status?.online ? 'Длинные описания, которых нет в словаре, отправляются в Google Translate; готовые переводы сохраняются на этом сервере BB. Это машинный перевод, возможны неточности.' : 'Сетевой перевод выключен. Работают словарь, шаблоны и уже сохранённые переводы.'}</p>
    <p>Не переводятся: сообщения в тредах и ответы агентов, Markdown, код, терминалы, редакторы, диффы, деревья файлов и пути, значения полей, названия тредов, проектов и имена людей, а также всё, что помечено <code>translate="no"</code> или <code>data-bb-russian-skip</code>.</p>
    <button type="button" className="russian-refresh" onClick={() => { reload(); void engine?.configure(); }}>Проверить состояние</button>
    <p className="russian-cli">Состояние: <code>bb russian-full status</code><br/>Отключение: <code>bb russian-full disable</code><br/>Включение: <code>bb russian-full enable</code></p>
  </div>;
}

export default definePluginApp(app => {
  app.experimental_icons?.register({ name: ICON, component: LanguageGlyph });
  if (app.experimental_sidebarFooter) {
    app.experimental_sidebarFooter.register({ kind: 'action', id: 'language', label: FOOTER_LABEL, icon: ICON, onActivate: () => languageStore.toggle() });
  } else {
    app.slots.sidebarFooterAction({ id: 'language', title: FOOTER_LABEL, icon: ICON, run: () => languageStore.toggle() });
  }
  app.contentScripts.register({ id: 'russian-full-interface', mount({ signal }) {
    const instance = new RussianDOM(document); engine = instance;
    instance.setLanguage(languageStore.get());
    instance.setClientNames(clientNames);
    const unsubscribe = languageStore.subscribe(() => instance.setLanguage(languageStore.get()));
    const stop = () => { unsubscribe(); instance.dispose(); if (engine === instance) engine = null; };
    signal.addEventListener('abort', stop, { once: true }); attach?.();
    return () => { signal.removeEventListener('abort', stop); stop(); };
  }});
  app.slots.experimental_appOverlay({ id: 'russian-full-bridge', component: Bridge });
  app.slots.settingsSection({ id: 'russian-full-status', title: 'Русский язык интерфейса', component: RussianSettings });
});
