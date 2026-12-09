import { DICTIONARY } from './dictionary';
import { GENERATED_PATTERNS } from './patterns.generated';

/**
 * Local templates for UI strings with variable parts. Variables never leave
 * the window. Order: hand-written templates (access, presence, counts,
 * relative times, plugin actions), then patterns generated from the bb
 * source (`patterns.generated.ts`).
 *
 * Pattern syntax (shared with i18n/patterns.ru.json):
 * - `{slot}` in English captures any text; in Russian it inserts it.
 * - `{slot:один|два|пять}` in Russian prints the Russian plural form for the
 *   number captured by `slot`.
 */

export type Forms = readonly [one: string, few: string, many: string];

/** Russian plural form for a number: 1 тред, 2 треда, 5 тредов, 1,5 треда. */
export function pluralRu(value: number, forms: Forms): string {
  if (!Number.isInteger(value)) return forms[1];
  const n = Math.abs(value) % 100, d = n % 10;
  if (n > 10 && n < 20) return forms[2];
  if (d === 1) return forms[0];
  if (d >= 2 && d <= 4) return forms[1];
  return forms[2];
}

export function parseCount(text: string): number | null {
  const s = text.trim().replace(/[\s  ,]/gu, '');
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
  return Number(s);
}

/** English count nouns → Russian forms. Used by "{n} threads" style strings. */
const NOUNS: Record<string, Forms> = {
  thread: ['тред', 'треда', 'тредов'], project: ['проект', 'проекта', 'проектов'],
  file: ['файл', 'файла', 'файлов'], folder: ['папка', 'папки', 'папок'], change: ['изменение', 'изменения', 'изменений'],
  message: ['сообщение', 'сообщения', 'сообщений'], machine: ['машина', 'машины', 'машин'], host: ['хост', 'хоста', 'хостов'],
  agent: ['агент', 'агента', 'агентов'], plugin: ['плагин', 'плагина', 'плагинов'], skill: ['навык', 'навыка', 'навыков'],
  task: ['задача', 'задачи', 'задач'], automation: ['автоматизация', 'автоматизации', 'автоматизаций'], run: ['запуск', 'запуска', 'запусков'],
  item: ['элемент', 'элемента', 'элементов'], result: ['результат', 'результата', 'результатов'], match: ['совпадение', 'совпадения', 'совпадений'],
  comment: ['комментарий', 'комментария', 'комментариев'], commit: ['коммит', 'коммита', 'коммитов'], branch: ['ветка', 'ветки', 'веток'],
  line: ['строка', 'строки', 'строк'], token: ['токен', 'токена', 'токенов'], tool: ['инструмент', 'инструмента', 'инструментов'],
  command: ['команда', 'команды', 'команд'], person: ['участник', 'участника', 'участников'], people: ['участник', 'участника', 'участников'],
  member: ['участник', 'участника', 'участников'], device: ['устройство', 'устройства', 'устройств'], account: ['аккаунт', 'аккаунта', 'аккаунтов'],
  update: ['обновление', 'обновления', 'обновлений'], error: ['ошибка', 'ошибки', 'ошибок'], warning: ['предупреждение', 'предупреждения', 'предупреждений'],
  attachment: ['вложение', 'вложения', 'вложений'], image: ['изображение', 'изображения', 'изображений'], session: ['сессия', 'сессии', 'сессий'],
  workflow: ['воркфлоу', 'воркфлоу', 'воркфлоу'], step: ['шаг', 'шага', 'шагов'], question: ['вопрос', 'вопроса', 'вопросов'],
  subagent: ['субагент', 'субагента', 'субагентов'], section: ['раздел', 'раздела', 'разделов'], label: ['метка', 'метки', 'меток'],
  environment: ['окружение', 'окружения', 'окружений'], worktree: ['worktree', 'worktree', 'worktree'], secret: ['секрет', 'секрета', 'секретов'],
  draft: ['черновик', 'черновика', 'черновиков'], tab: ['вкладка', 'вкладки', 'вкладок'], window: ['окно', 'окна', 'окон'],
  minute: ['минута', 'минуты', 'минут'], hour: ['час', 'часа', 'часов'], day: ['день', 'дня', 'дней'], week: ['неделя', 'недели', 'недель'],
  month: ['месяц', 'месяца', 'месяцев'], year: ['год', 'года', 'лет'], second: ['секунда', 'секунды', 'секунд'],
  viewer: ['зритель', 'зрителя', 'зрителей'], other: ['другой', 'других', 'других'], more: ['ещё', 'ещё', 'ещё'],
};
const AGO_FORMS: Record<string, Forms> = {
  second: ['секунду', 'секунды', 'секунд'], minute: ['минуту', 'минуты', 'минут'], hour: ['час', 'часа', 'часов'],
  day: ['день', 'дня', 'дней'], week: ['неделю', 'недели', 'недель'], month: ['месяц', 'месяца', 'месяцев'], year: ['год', 'года', 'лет'],
};
const SHORT_UNITS: Record<string, string> = { s: 'с', sec: 'с', m: 'мин', min: 'мин', h: 'ч', hr: 'ч', d: 'дн.', w: 'нед.', mo: 'мес.', y: 'г.', yr: 'г.' };
const MONTHS: Record<string, string> = { Jan: 'янв.', Feb: 'февр.', Mar: 'мар.', Apr: 'апр.', May: 'мая', Jun: 'июн.', Jul: 'июл.', Aug: 'авг.', Sep: 'сент.', Sept: 'сент.', Oct: 'окт.', Nov: 'нояб.', Dec: 'дек.' };
const WEEKDAYS: Record<string, string> = { Mon: 'Пн', Tue: 'Вт', Wed: 'Ср', Thu: 'Чт', Fri: 'Пт', Sat: 'Сб', Sun: 'Вс', Monday: 'Понедельник', Tuesday: 'Вторник', Wednesday: 'Среда', Thursday: 'Четверг', Friday: 'Пятница', Saturday: 'Суббота', Sunday: 'Воскресенье' };

function nounForms(word: string): Forms | null {
  const lower = word.toLowerCase();
  if (NOUNS[lower]) return NOUNS[lower]!;
  if (lower.endsWith('ies') && NOUNS[lower.slice(0, -3) + 'y']) return NOUNS[lower.slice(0, -3) + 'y']!;
  if (lower.endsWith('es') && NOUNS[lower.slice(0, -2)]) return NOUNS[lower.slice(0, -2)]!;
  if (lower.endsWith('s') && NOUNS[lower.slice(0, -1)]) return NOUNS[lower.slice(0, -1)]!;
  return null;
}

/** "5m ago", "3 hours ago", "in 2 days", "Yesterday", "Dec 8", "Tomorrow 9:30 AM". */
export function relativeTime(text: string): string | null {
  let m = text.match(/^(\d+)\s?(s|sec|m|min|h|hr|d|w|mo|y|yr) ago$/);
  if (m) return `${m[1]} ${SHORT_UNITS[m[2]!]} назад`;
  m = text.match(/^(?:in )?(\d+)\s?(s|sec|m|min|h|hr|d|w|mo|y|yr)$/);
  if (m && text.startsWith('in ')) return `через ${m[1]} ${SHORT_UNITS[m[2]!]}`;
  m = text.match(/^(\d+|an?|one) (second|minute|hour|day|week|month|year)s? ago$/);
  if (m) {
    const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : 1;
    const word = pluralRu(n, AGO_FORMS[m[2]!]!);
    return /^\d+$/.test(m[1]!) ? `${n} ${word} назад` : `${word} назад`;
  }
  m = text.match(/^in (\d+|an?|one) (second|minute|hour|day|week|month|year)s?$/);
  if (m) {
    const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : 1;
    const word = pluralRu(n, AGO_FORMS[m[2]!]!);
    return /^\d+$/.test(m[1]!) ? `через ${n} ${word}` : `через ${word}`;
  }
  m = text.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec) (\d{1,2})(?:, (\d{4}))?$/);
  if (m) return `${m[2]} ${MONTHS[m[1]!]}${m[3] ? ` ${m[3]} г.` : ''}`;
  m = text.match(/^(Tomorrow|Today|Yesterday) (?:at )?(\d{1,2}:\d{2}(?:\s?[AP]M)?)$/);
  if (m) return `${{ Tomorrow: 'Завтра', Today: 'Сегодня', Yesterday: 'Вчера' }[m[1]!]} в ${m[2]}`;
  m = text.match(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) (\d{1,2}:\d{2}(?:\s?[AP]M)?)$/);
  if (m) return `${WEEKDAYS[m[1]!]} ${m[2]}`;
  return null;
}

/** Slot names whose values are bb UI words (status, level…), not user content. */
const UI_SLOT = /^(?:status|state|label|kind|mode|level|access|role|type|direction|nextDirection|sortSummary|value|tone|phase|verb|action|STATUS_LABELS|\w*Label|\w*Status|\w*State|\w*Kind|\w*Mode|\w*Level|time|ago|when|relative\w*|formatRelativeTime\w*)$/;
const SUFFIX_VALUES = new Set(['', 's', 'es', 'ies', 'y', 'a', 'an']);

export type TemplateContext = {
  /** Exact names that must never change: projects, hosts, people, threads, custom exceptions. */
  userNames: Set<string>;
  /**
   * False in zones that may show user data (timeline rows, plugin UIs): there
   * only specific patterns apply, so "Open {path}" never rewrites a task title.
   */
  generic?: boolean;
};

function slotValue(slot: string, value: string, ctx: TemplateContext): string {
  const trimmed = value.trim();
  if (!trimmed || ctx.userNames.has(trimmed) || !UI_SLOT.test(slot)) return value;
  const time = relativeTime(trimmed);
  if (time) return value.replace(trimmed, time);
  const local = DICTIONARY[trimmed];
  if (local) return value.replace(trimmed, /^[a-z]/.test(trimmed) ? local.charAt(0).toLowerCase() + local.slice(1) : local);
  return value;
}

/** generic: two or fewer literal words ("Open {path}"). Such patterns run only in core chrome. */
type Compiled = { en: string; re: RegExp; slots: string[]; ru: string; anchor: string; literal: number; generic: boolean };

const SLOT_RE = /\{([A-Za-z_$][\w$]*)\}/g;
function escapeRegex(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function compilePattern(en: string, ru: string): Compiled | null {
  const slots: string[] = [];
  let source = '^', last = 0, literal = 0, anchor = '';
  for (const m of en.matchAll(SLOT_RE)) {
    const piece = en.slice(last, m.index);
    source += escapeRegex(piece); literal += piece.replace(/[^A-Za-z]/g, '').length;
    if (piece.trim().length > anchor.length) anchor = piece.trim();
    slots.push(m[1]!);
    source += '(.*?)';
    last = m.index! + m[0].length;
  }
  const tail = en.slice(last);
  source += escapeRegex(tail) + '$'; literal += tail.replace(/[^A-Za-z]/g, '').length;
  if (tail.trim().length > anchor.length) anchor = tail.trim();
  if (!slots.length || literal < 3) return null;
  const words = en.replace(SLOT_RE, ' ').split(/\s+/).filter(w => /[A-Za-z]{2}/.test(w)).length;
  // Russian may reference only slots that exist in the English pattern.
  for (const m of ru.matchAll(/\{([A-Za-z_$][\w$]*)(?::[^}]*)?\}/g)) if (!slots.includes(m[1]!)) return null;
  return { en, re: new RegExp(source, 'su'), slots, ru, anchor, literal, generic: words <= 2 };
}

export function renderPattern(p: Compiled, text: string, ctx: TemplateContext): string | null {
  const m = text.match(p.re);
  if (!m) return null;
  const values: Record<string, string> = {};
  p.slots.forEach((slot, i) => { values[slot] = m[i + 1]!; });
  for (const slot of p.slots) {
    const value = values[slot]!.trim();
    // A captured value may disappear only when it is an English plural suffix.
    if (!p.ru.includes(`{${slot}}`) && !p.ru.includes(`{${slot}:`) && !SUFFIX_VALUES.has(value)) return null;
    // "Use {x}" must not swallow a whole English sentence ("Use X to inspect…").
    if (p.generic && value.split(/\s+/).length >= 4 && !ctx.userNames.has(value)) return null;
  }
  let failed = false;
  const out = p.ru.replace(/\{([A-Za-z_$][\w$]*)(?::([^}]*))?\}/g, (_all, slot: string, forms?: string) => {
    const value = values[slot] ?? '';
    if (forms === undefined) return slotValue(slot, value, ctx);
    const n = parseCount(value);
    const list = forms.split('|');
    if (n === null || list.length !== 3) { failed = true; return ''; }
    return pluralRu(n, list as unknown as Forms);
  });
  return failed ? null : out;
}

let compiled: Compiled[] | null = null;
function generated(): Compiled[] {
  if (compiled) return compiled;
  compiled = [];
  for (const [en, ru] of Object.entries(GENERATED_PATTERNS)) {
    const c = compilePattern(en, ru);
    if (c) compiled.push(c);
  }
  // Longer literal text first: the most specific pattern wins.
  compiled.sort((a, b) => b.literal - a.literal);
  return compiled;
}

const VERBS: Record<string, string> = { Enable: 'Включить', Disable: 'Отключить', Install: 'Установить', Uninstall: 'Удалить', Update: 'Обновить', Reload: 'Перезагрузить', Configure: 'Настроить', Open: 'Открыть', Remove: 'Убрать', Delete: 'Удалить', Rename: 'Переименовать', Archive: 'Архивировать', Copy: 'Копировать', Hide: 'Скрыть', Show: 'Показать', Connect: 'Подключить', Disconnect: 'Отключить', Restart: 'Перезапустить', Stop: 'Остановить', Start: 'Запустить', Retry: 'Повторить', Edit: 'Изменить', Select: 'Выбрать', Pin: 'Закрепить', Unpin: 'Открепить' };

function creatorPhrase(creator: string): { who: string; verb3: boolean } {
  if (creator === 'you') return { who: 'вы', verb3: false };
  if (creator === 'its creator') return { who: 'автор', verb3: true };
  return { who: creator, verb3: true };
}

/** Hand-written templates for the most visible strings with variables. */
function handwritten(text: string, names: Set<string>, ctx: TemplateContext): string | null {
  const isName = (s: string) => names.has(s) || ctx.userNames.has(s);
  let m: RegExpMatchArray | null;
  // Thread access (multiplayer).
  if ((m = text.match(/^Read-only: only (.+) can write$/))) { const c = creatorPhrase(m[1]!); return `Только чтение: писать ${c.verb3 ? 'может' : 'можете'} только ${c.who}`; }
  if ((m = text.match(/^Private: only (.+) can see it$/))) { const c = creatorPhrase(m[1]!); return `Личный: ${c.verb3 ? 'видит' : 'видите'} только ${c.who}`; }
  if ((m = text.match(/^Only (.+) can write$/))) { const c = creatorPhrase(m[1]!); return `Писать ${c.verb3 ? 'может' : 'можете'} только ${c.who}`; }
  if ((m = text.match(/^Only (.+) can see (?:it|this thread)$/))) { const c = creatorPhrase(m[1]!); return `${c.verb3 ? 'Видит' : 'Видите'} только ${c.who}`; }
  // Presence and typing.
  if ((m = text.match(/^(.+) and (\d+) others? (?:are|is) typing$/))) return `${m[1]} и ещё ${m[2]} печатают`;
  if ((m = text.match(/^(.+) and (.+) are typing$/))) return `${m[1]} и ${m[2]} печатают`;
  if ((m = text.match(/^(.+) is typing(…|\.\.\.)?$/))) return `${m[1]} печатает${m[2] ? '…' : ''}`;
  if ((m = text.match(/^(\d+) here$/))) return `Здесь: ${m[1]}`;
  if ((m = text.match(/^(\d+) (?:viewers?|people) here$/))) return `Здесь: ${m[1]}`;
  // Relative times and dates.
  const time = relativeTime(text);
  if (time) return time;
  if ((m = text.match(/^(Updated|Created|Edited|Archived|Started|Finished|Last updated|Last run|Last checked|Next run|Modified|Imported|Installed|Added|Saved|Sent|Scheduled|Due|Ran|Opened|Closed|Merged) (.+)$/))) {
    const t = relativeTime(m[2]!);
    const words: Record<string, string> = { Updated: 'Обновлено', Created: 'Создано', Edited: 'Изменено', Archived: 'В архиве с', Started: 'Начато', Finished: 'Завершено', 'Last updated': 'Обновлено', 'Last run': 'Последний запуск', 'Last checked': 'Проверено', 'Next run': 'Следующий запуск', Modified: 'Изменено', Imported: 'Импортировано', Installed: 'Установлено', Added: 'Добавлено', Saved: 'Сохранено', Sent: 'Отправлено', Scheduled: 'Запланировано', Due: 'Срок', Ran: 'Запущено', Opened: 'Открыто', Closed: 'Закрыто', Merged: 'Слито' };
    if (t) return `${words[m[1]!]} ${t}`;
  }
  // "{n} threads", "{n} files changed"-like counts.
  if ((m = text.match(/^(\d[\d,   ]*) ([A-Za-z]+)$/))) {
    const forms = nounForms(m[2]!); const n = parseCount(m[1]!);
    if (forms && n !== null) return `${m[1]} ${pluralRu(n, forms)}`;
  }
  if ((m = text.match(/^\+?(\d[\d,]*) more$/))) return `ещё ${m[1]}`;
  if ((m = text.match(/^and (\d[\d,]*) more$/))) return `и ещё ${m[1]}`;
  if ((m = text.match(/^(\d[\d,]*) of (\d[\d,]*)$/))) return `${m[1]} из ${m[2]}`;
  if ((m = text.match(/^(\d[\d,]*) selected$/))) return `Выбрано: ${m[1]}`;
  if ((m = text.match(/^(\d[\d,]*) updates? available$/))) return `Доступно обновлений: ${m[1]}`;
  if ((m = text.match(/^(\d[\d,]*) unread$/))) return `Непрочитанных: ${m[1]}`;
  if ((m = text.match(/^(\d+)% left$/))) return `Осталось ${m[1]}%`;
  if ((m = text.match(/^(\d+)% used$/))) return `Использовано ${m[1]}%`;
  // Plugin and name actions (from bb-plugin-russian).
  m = text.match(/^(Enable|Disable|Install|Uninstall|Update|Reload|Configure) (.+)$/);
  if (m && isName(m[2]!)) return `${VERBS[m[1]!]} ${m[2]}`;
  m = text.match(/^Open (.+) details$/);
  if (m && isName(m[1]!)) return `Открыть сведения: ${m[1]}`;
  m = text.match(/^(.+)'s GitHub avatar$/);
  if (m) return `Аватар ${m[1]} на GitHub`;
  m = text.match(/^(.+) installed — (.+)$/);
  if (m && isName(m[1]!)) {
    const label = DICTIONARY[m[2]!];
    const count = m[2]!.match(/^([\d\s,.]+) installs?$/);
    if (label || count) return `${m[1]} установлен — ${label ?? `установок: ${count![1]}`}`;
  }
  m = text.match(/^Filter plugins by (category|source): (.+)$/);
  if (m && DICTIONARY[m[2]!]) return `${m[1] === 'category' ? 'Категория' : 'Источник'}: ${DICTIONARY[m[2]!]}`;
  m = text.match(/^(Sort|Project|Model|Provider|Status|Priority|Assignee|Label|Access|Reasoning|Effort|Mode|Machine|Branch): (.+)$/);
  if (m && DICTIONARY[m[1]!]) return `${DICTIONARY[m[1]!]}: ${ctx.userNames.has(m[2]!) ? m[2] : DICTIONARY[m[2]!] ?? m[2]}`;
  m = text.match(/^(Expand|Collapse) (.+) section$/);
  if (m) return `${m[1] === 'Expand' ? 'Развернуть' : 'Свернуть'} раздел ${DICTIONARY[m[2]!] && !ctx.userNames.has(m[2]!) ? DICTIONARY[m[2]!] : m[2]}`;
  m = text.match(/^New thread in (.+)$/);
  if (m) return `Новый тред в ${DICTIONARY[m[1]!] && !ctx.userNames.has(m[1]!) ? DICTIONARY[m[1]!] : m[1]}`;
  m = text.match(/^(.+) actions$/);
  if (m && (isName(m[1]!) || m[1] === 'Pinned')) return `Действия: ${DICTIONARY[m[1]!] && !ctx.userNames.has(m[1]!) ? DICTIONARY[m[1]!] : m[1]}`;
  return null;
}

/** Translate a whole UI string with variable parts, or return null. */
export function translateTemplate(text: string, names: Set<string>, ctx: TemplateContext = { userNames: new Set() }): string | null {
  const hand = handwritten(text, names, ctx);
  if (hand !== null) return hand;
  for (const p of generated()) {
    if (p.generic && ctx.generic === false) continue;
    if (p.anchor && !text.includes(p.anchor)) continue;
    const out = renderPattern(p, text, ctx);
    if (out !== null) return out;
  }
  return null;
}
