// Small animated examples drawn inside the caption bubble. They show what a
// click would do without doing it: no message is sent, nothing is changed.
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type { TourPerson } from "@/lib/fork-sdk";
import type { Lang, MockId, Text } from "@/lib/steps";
import { SAMPLE_TASK } from "@/lib/steps";

export interface MockProps {
  lang: Lang;
  compact: boolean;
  reducedMotion: boolean;
  people: readonly TourPerson[];
  me: TourPerson | null;
  /** The real composer could not be used: type the example here instead. */
  typeHere: boolean;
}

const t = (lang: Lang, text: Text) => text[lang];

function delay(ms: number): CSSProperties {
  return { animationDelay: `${ms}ms` };
}

function Glyph({ name, size = 14 }: { name: string; size?: number }) {
  return (
    <span data-bbt="glyph" style={{ width: size, height: size }} aria-hidden>
      <Icon name={name} style={{ width: size, height: size }} aria-hidden />
    </span>
  );
}

export function GraduationCap({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2.5 9 12 4.5 21.5 9 12 13.5 2.5 9Z" />
      <path d="M6.5 11v4.2c0 1.6 2.5 3.3 5.5 3.3s5.5-1.7 5.5-3.3V11" />
      <path d="M21.5 9v5.5" />
    </svg>
  );
}

const HUES = [18, 160, 220, 280, 340, 95];

function hueOf(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return HUES[hash % HUES.length]!;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? parts[0]![0]! + parts[1]![0]! : (parts[0] ?? "?").slice(0, 1)).toUpperCase();
}

export function Avatar({ person, size = 20 }: { person: Pick<TourPerson, "id" | "displayName" | "avatarUrl">; size?: number }) {
  const style: CSSProperties = { width: size, height: size, fontSize: Math.round(size * 0.42) };
  if (person.avatarUrl) {
    return <img data-bbt="avatar" src={person.avatarUrl} alt="" referrerPolicy="no-referrer" loading="lazy" style={style} />;
  }
  return (
    <span data-bbt="avatar" aria-hidden style={{ ...style, background: `oklch(62% 0.12 ${hueOf(person.id)})` }}>
      {initials(person.displayName)}
    </span>
  );
}

/** Example people: real ones when bb has them, friendly placeholders otherwise. */
function cast(lang: Lang, people: readonly TourPerson[], me: TourPerson | null) {
  const others = people.filter((person) => person.id !== me?.id);
  const fallback: TourPerson[] = [
    { id: "x-anna", displayName: lang === "ru" ? "Анна" : "Anna", avatarUrl: null, isOwner: false },
    { id: "x-misha", displayName: lang === "ru" ? "Миша" : "Mike", avatarUrl: null, isOwner: false },
  ];
  const you: TourPerson = me ?? { id: "x-you", displayName: lang === "ru" ? "Вы" : "You", avatarUrl: null, isOwner: false };
  const friends = [...others, ...fallback].slice(0, 2);
  return { you, friends };
}

function firstName(person: TourPerson): string {
  return person.displayName.trim().split(/\s+/)[0] ?? person.displayName;
}

function Frame({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div data-bbt="mock" role="img" aria-label={label}>
      {children}
    </div>
  );
}

function Welcome({ lang }: MockProps) {
  const panes: Text[] = [
    { ru: "Треды", en: "Threads" },
    { ru: "Разговор", en: "Chat" },
    { ru: "Панель", en: "Panel" },
  ];
  return (
    <Frame label={t(lang, { ru: "Схема окна bb", en: "The bb window" })}>
      <div data-bbt="layout">
        {panes.map((pane, index) => (
          <div key={index} data-bbt="layout-pane" data-pane={index} style={delay(120 + index * 180)}>
            <span data-bbt="layout-lines" />
            <span data-bbt="layout-caption">{t(lang, pane)}</span>
          </div>
        ))}
      </div>
    </Frame>
  );
}

function Threads({ lang, compact }: MockProps) {
  if (!compact) return null;
  const rows: Text[] = [
    { ru: "Список покупок", en: "Shopping list" },
    { ru: "Поездка на дачу", en: "Weekend trip" },
    { ru: "Домашка по физике", en: "Physics homework" },
  ];
  return (
    <Frame>
      <div data-bbt="list">
        {rows.map((row, index) => (
          <div key={index} data-bbt="list-row" style={delay(100 + index * 140)}>
            <Glyph name="MessageSquare" size={13} />
            <span>{t(lang, row)}</span>
          </div>
        ))}
      </div>
    </Frame>
  );
}

function useTypedText(text: string, active: boolean, reducedMotion: boolean): string {
  const [count, setCount] = useState(active && !reducedMotion ? 0 : text.length);
  useEffect(() => {
    if (!active || reducedMotion) return;
    let index = 0;
    const timer = setInterval(() => {
      index += 1;
      setCount(index);
      if (index >= text.length) clearInterval(timer);
    }, 45);
    return () => clearInterval(timer);
  }, [text, active, reducedMotion]);
  return text.slice(0, count);
}

function Typing({ lang, compact, typeHere, reducedMotion }: MockProps) {
  const typed = useTypedText(SAMPLE_TASK[lang], typeHere, reducedMotion);
  return (
    <Frame>
      {typeHere ? (
        <div data-bbt="fake-input">
          <span>{typed}</span>
          <span data-bbt="caret" />
        </div>
      ) : null}
      <div data-bbt="keys">
        {compact ? (
          <span data-bbt="key-hint">
            <span data-bbt="send-dot">
              <Glyph name="ArrowUp" size={12} />
            </span>
            {t(lang, { ru: "отправить", en: "send" })}
          </span>
        ) : (
          <>
            <span data-bbt="key-hint">
              <kbd>Enter</kbd> {t(lang, { ru: "отправить", en: "send" })}
            </span>
            <span data-bbt="key-hint">
              <kbd>Shift</kbd>+<kbd>Enter</kbd> {t(lang, { ru: "новая строка", en: "new line" })}
            </span>
          </>
        )}
      </div>
    </Frame>
  );
}

function Models({ lang }: MockProps) {
  const levels: Array<{ label: string; note: Text }> = [
    { label: "Low", note: { ru: "быстро", en: "fast" } },
    { label: "Medium", note: { ru: "обычно", en: "usual" } },
    { label: "High", note: { ru: "тщательно", en: "careful" } },
  ];
  return (
    <Frame>
      <div data-bbt="menu" style={delay(500)}>
        <div data-bbt="menu-row" data-selected="true">
          <Glyph name="Bot" size={13} />
          <span>Claude Opus</span>
          <Glyph name="Check" size={12} />
        </div>
        <div data-bbt="menu-row">
          <Glyph name="Bot" size={13} />
          <span>Claude Sonnet</span>
        </div>
        <div data-bbt="levels">
          {levels.map((level, index) => (
            <div key={level.label} data-bbt="level" data-level={index}>
              <span data-bbt="level-name">{level.label}</span>
              <span data-bbt="level-note">{t(lang, level.note)}</span>
            </div>
          ))}
          <span data-bbt="level-thumb" />
        </div>
      </div>
    </Frame>
  );
}

function Account({ lang, me }: MockProps) {
  const name = me ? firstName(me) : lang === "ru" ? "Вы" : "You";
  return (
    <Frame>
      <div data-bbt="chips">
        <span data-bbt="chip" style={delay(200)}>
          {me ? <Avatar person={me} size={16} /> : <Glyph name="UserRound" size={13} />}
          {lang === "ru" ? `Claude Code — ${name}` : `${name}'s Claude Code`}
        </span>
        <span data-bbt="chip" data-tone="warn" style={delay(650)}>
          <Glyph name="AlertCircle" size={13} />
          {t(lang, { ru: "Claude не подключён", en: "Claude not connected" })}
        </span>
      </div>
    </Frame>
  );
}

const ACCESS: Array<{ icon: string; label: Text; note: Text }> = [
  {
    icon: "Globe",
    label: { ru: "Все могут писать", en: "Everyone can write" },
    note: { ru: "все видят и пишут", en: "everyone sees and writes" },
  },
  {
    icon: "Eye",
    label: { ru: "Все могут читать", en: "Everyone can read" },
    note: { ru: "пишете только вы", en: "only you write" },
  },
  {
    icon: "Lock",
    label: { ru: "Только я", en: "Only me" },
    note: { ru: "видите только вы", en: "only you see it" },
  },
];

function Access({ lang }: MockProps) {
  return (
    <Frame>
      <div data-bbt="menu" style={delay(450)}>
        {ACCESS.map((option, index) => (
          <div key={option.icon} data-bbt="menu-row" data-tall="true" data-access-row={index}>
            <Glyph name={option.icon} size={13} />
            <span data-bbt="row-text">
              <span>{t(lang, option.label)}</span>
              <span data-bbt="muted">{t(lang, option.note)}</span>
            </span>
          </div>
        ))}
        <span data-bbt="row-highlight" data-tall="true" />
      </div>
    </Frame>
  );
}

function AccessLater({ lang }: MockProps) {
  return (
    <Frame>
      <div data-bbt="header-mock">
        <span data-bbt="header-title">{t(lang, { ru: "Список покупок", en: "Shopping list" })}</span>
        <span data-bbt="header-access">
          {ACCESS.map((option, index) => (
            <span key={option.icon} data-bbt="access-icon" data-cycle={index}>
              <Glyph name={option.icon} size={13} />
            </span>
          ))}
        </span>
      </div>
      <div data-bbt="legend">
        {ACCESS.map((option) => (
          <span key={option.icon} data-bbt="legend-item">
            <Glyph name={option.icon} size={12} />
            {t(lang, option.label)}
          </span>
        ))}
      </div>
    </Frame>
  );
}

function Timeline({ lang, people, me }: MockProps) {
  const { friends } = cast(lang, people, me);
  const friend = friends[0]!;
  const steps: Array<{ icon: string; label: Text }> = [
    { icon: "FileText", label: { ru: "Читает файлы", en: "Reads files" } },
    { icon: "Terminal", label: { ru: "Запускает команду", en: "Runs a command" } },
    { icon: "MessageSquare", label: { ru: "Пишет ответ", en: "Writes the answer" } },
  ];
  return (
    <Frame>
      <div data-bbt="timeline">
        <div data-bbt="bubble-user" style={delay(100)}>
          {t(lang, { ru: "Сделай список покупок на неделю…", en: "Make a shopping list for the week…" })}
        </div>
        {steps.map((step, index) => (
          <div key={step.icon} data-bbt="work-row" style={delay(600 + index * 900)}>
            <span data-bbt="work-state">
              <span data-bbt="spinner" style={{ animationDelay: `0ms, ${1300 + index * 900}ms` }} />
              <span data-bbt="done" style={delay(1350 + index * 900)}>
                <Glyph name="Check" size={11} />
              </span>
            </span>
            <Glyph name={step.icon} size={13} />
            <span>{t(lang, step.label)}</span>
          </div>
        ))}
        <div data-bbt="answer" style={delay(3400)}>
          {t(lang, { ru: "Готово! Вот список на 7 дней…", en: "Done! Here is the list for 7 days…" })}
        </div>
        <span data-bbt="stop" style={{ animationDelay: "500ms, 3300ms" }}>
          <Glyph name="Square" size={10} />
          {t(lang, { ru: "Стоп", en: "Stop" })}
        </span>
        <div data-bbt="queued" style={delay(2100)}>
          <Avatar person={friend} size={14} />
          <span data-bbt="muted">{t(lang, { ru: "В очереди:", en: "Queued:" })}</span>
          <span>{t(lang, { ru: "«И добавь десерты»", en: "“Add desserts too”" })}</span>
        </div>
      </div>
    </Frame>
  );
}

function Together({ lang, people, me }: MockProps) {
  const { you, friends } = cast(lang, people, me);
  const viewers = [you, ...friends];
  const typist = friends[0]!;
  return (
    <Frame>
      <div data-bbt="header-mock">
        <span data-bbt="header-title">{t(lang, { ru: "Список покупок", en: "Shopping list" })}</span>
        <span data-bbt="presence">
          {viewers.map((person, index) => (
            <span key={person.id} data-bbt="presence-avatar" style={delay(150 + index * 160)}>
              <Avatar person={person} size={18} />
            </span>
          ))}
          <span data-bbt="muted">{t(lang, { ru: `${viewers.length} здесь`, en: `${viewers.length} here` })}</span>
        </span>
      </div>
      <div data-bbt="message" style={delay(700)}>
        <span data-bbt="author">
          <Avatar person={friends[1] ?? typist} size={14} />
          {firstName(friends[1] ?? typist)}
        </span>
        <span data-bbt="bubble-user">{t(lang, { ru: "Добавь ещё фрукты", en: "Add some fruit too" })}</span>
      </div>
      <div data-bbt="typing-line" style={delay(1300)}>
        <Avatar person={typist} size={14} />
        {lang === "ru" ? `${firstName(typist)} печатает` : `${firstName(typist)} is typing`}
        <span data-bbt="dots">
          <i />
          <i />
          <i />
        </span>
      </div>
    </Frame>
  );
}

function Panel({ lang }: MockProps) {
  const tabs: Array<{ icon: string; label: Text }> = [
    { icon: "Folder", label: { ru: "Файлы", en: "Files" } },
    { icon: "GitBranch", label: { ru: "Изменения", en: "Changes" } },
    { icon: "Terminal", label: { ru: "Терминал", en: "Terminal" } },
    { icon: "Info", label: { ru: "Info", en: "Info" } },
  ];
  return (
    <Frame>
      <div data-bbt="tabs">
        {tabs.map((tab, index) => (
          <span key={tab.icon} data-bbt="tab" data-tab={index}>
            <Glyph name={tab.icon} size={13} />
            {t(lang, tab.label)}
          </span>
        ))}
      </div>
    </Frame>
  );
}

function People({ lang, people, me }: MockProps) {
  const shown = (people.length > 0 ? people : cast(lang, people, me).friends).slice(0, 3);
  return (
    <Frame>
      <div data-bbt="list">
        {shown.map((person, index) => (
          <div key={person.id} data-bbt="list-row" style={delay(100 + index * 140)}>
            <Avatar person={person} size={18} />
            <span>{person.displayName}</span>
            {person.id === me?.id ? (
              <span data-bbt="online">{t(lang, { ru: "в сети", en: "online" })}</span>
            ) : person.isOwner ? (
              <span data-bbt="muted">{t(lang, { ru: "владелец", en: "owner" })}</span>
            ) : null}
          </div>
        ))}
        <div data-bbt="list-row" data-pending="true" style={delay(150 + shown.length * 140)}>
          <Avatar person={{ id: "x-new", displayName: lang === "ru" ? "Новый человек" : "New person", avatarUrl: null }} size={18} />
          <span>{t(lang, { ru: "Новый человек", en: "New person" })}</span>
          <span data-bbt="approve">{t(lang, { ru: "Одобрить", en: "Approve" })}</span>
        </div>
      </div>
    </Frame>
  );
}

function Language(_props: MockProps) {
  return (
    <Frame>
      <div data-bbt="lang-toggle">
        <span data-bbt="lang-option" data-option="ru">
          RU
        </span>
        <span data-bbt="lang-option" data-option="en">
          EN
        </span>
        <span data-bbt="lang-thumb" />
      </div>
    </Frame>
  );
}

function Finish({ lang, me }: MockProps) {
  return (
    <Frame label={t(lang, { ru: "Нижняя панель слева", en: "The footer on the left" })}>
      <div data-bbt="footer-mock">
        <span data-bbt="footer-item">{me ? <Avatar person={me} size={16} /> : <Glyph name="UserRound" size={14} />}</span>
        <span data-bbt="footer-item" data-active="true">
          <GraduationCap size={15} />
        </span>
        <span data-bbt="footer-item">
          <Glyph name="Smartphone" size={14} />
        </span>
        <span data-bbt="footer-item">
          <Glyph name="MoreHorizontal" size={14} />
        </span>
      </div>
    </Frame>
  );
}

const MOCKS: Record<MockId, (props: MockProps) => ReactNode> = {
  welcome: Welcome,
  threads: Threads,
  typing: Typing,
  models: Models,
  account: Account,
  access: Access,
  timeline: Timeline,
  together: Together,
  "access-later": AccessLater,
  panel: Panel,
  people: People,
  language: Language,
  finish: Finish,
};

export function Mock({ id, ...props }: MockProps & { id: MockId }) {
  const Component = MOCKS[id];
  return <Component {...props} />;
}
