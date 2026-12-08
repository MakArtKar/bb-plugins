// The tour: what each step points at and what it says.
//
// Targets are CSS selectors tried in order; the first visible match wins. A
// selector that starts with "all:" spotlights the union of every visible
// match (for example all thread groups of the sidebar). Selectors use data-*
// attributes and keyboard-shortcut attributes, never visible text or
// aria-label text, because a translation plugin may rewrite those.

export type Lang = "ru" | "en";
export type Text = Record<Lang, string>;

/** Small animated examples drawn inside the caption bubble. */
export type MockId =
  | "welcome"
  | "threads"
  | "typing"
  | "models"
  | "account"
  | "access"
  | "timeline"
  | "together"
  | "access-later"
  | "panel"
  | "people"
  | "language"
  | "finish";

/**
 * The page a step needs. `stay`: wherever the person is. `app`: any page with
 * the thread sidebar (not Settings). `compose`: the new-thread screen.
 * `people`: Settings → People. `back`: the page the tour started on, or the
 * new-thread screen when that was a Settings page (steps about a thread show
 * the real thread when the tour started on one).
 */
export type StepRoute = "stay" | "app" | "compose" | "people" | "back";

/**
 * What the fake cursor does. `point` moves to the target, `click` also shows
 * a click ripple, `type` clicks and then types `sample` into the real
 * composer. `click-compose` clicks and then opens the new-thread screen.
 */
export type CursorAction = "none" | "point" | "click" | "click-compose" | "type";

export interface StepDef {
  id: string;
  route: StepRoute;
  /** Candidates on wide screens, best first. Empty: a centred bubble. */
  targets: readonly string[];
  /** Candidates tried first on phone-width screens. */
  compactTargets?: readonly string[];
  /** Skipped when none of its targets is on screen. */
  optional?: boolean;
  /** Shown only when bb shows people (multiplayer on, two people or more). */
  needsPeople?: boolean;
  cursor: CursorAction;
  title: Text;
  body: Text;
  /** Replaces `body` on phone-width screens. */
  compactBody?: Text;
  /** Added under the body when no target is on screen: where to find it. */
  missing?: Text;
  /** Bubble side to try first on wide screens (sidebar items read better beside). */
  prefer?: "right";
  /** Extra line when a fallback target is the one on screen, keyed by its selector. */
  notes?: Partial<Record<string, Text>>;
  mock?: MockId;
}

export const TOUR_BUTTON_ACTION_ID = "onboarding-tour";

/** `data-footer-item` of this plugin's footer button. */
export function tourButtonKey(pluginId: string): string {
  return `plugin:${encodeURIComponent(pluginId)}/${encodeURIComponent(TOUR_BUTTON_ACTION_ID)}`;
}

export const SAMPLE_TASK: Text = {
  ru: "Сделай список покупок на неделю: завтраки, обеды и ужины на двоих, без рыбы.",
  en: "Make a shopping list for the week: breakfasts, lunches and dinners for two, no fish.",
};

const SIDEBAR_TRIGGER = 'button[data-sidebar="trigger"]';
const COMPOSER = '[data-app-composer-role="primary"]';

export const SELECTORS = {
  sidebarTrigger: SIDEBAR_TRIGGER,
  threadGroups: 'all:[data-sidebar="content"] [data-sidebar="group"]',
  sidebarContent: '[data-sidebar="content"]',
  sidebar: '[data-sidebar="sidebar"]',
  newThread: '[data-sidebar-header-slot] button[aria-keyshortcuts$="Shift+O"]',
  newThreadAny: "[data-sidebar-header-slot] button",
  composerBox: `${COMPOSER} [data-composer-box]`,
  composerShell: COMPOSER,
  composerAny: "[data-promptbox-shell]",
  modelPicker: `${COMPOSER} button[aria-keyshortcuts$="Shift+M"]`,
  modelPickerAny: 'button[aria-keyshortcuts$="Shift+M"]',
  accountChip: `${COMPOSER} [data-composer-account]`,
  accessPicker: "[data-thread-access-picker]",
  newThreadFooter: "[data-new-thread-footer]",
  presence: "[data-thread-header-presence]",
  messageAuthor: "[data-message-author]",
  threadCreator: "[data-sidebar-thread-creator]",
  headerAccessButton: "[data-thread-header-access-button]",
  headerAccess: "[data-thread-header-access]",
  infoAccess: "[data-thread-info-access]",
  rowAccess: "[data-sidebar-thread-access]",
  panelChrome: '[data-testid="thread-secondary-panel-top-chrome"]',
  panelToggle: 'button[aria-keyshortcuts$="+J"][aria-expanded]',
  peopleList: "[data-people-settings] ul:has(> li[data-person-id])",
  peopleSettings: "[data-people-settings]",
  languageButton: '[data-footer-item*="russian"]',
  footerMore: "#sidebar-footer-more",
  account: '[data-footer-item="builtin:account"]',
} as const;

/** The finish step points at this plugin's own footer button. */
export function tourButtonSelectors(pluginId: string): string[] {
  return [`[data-footer-item="${tourButtonKey(pluginId)}"]`, `[data-footer-item$="/${TOUR_BUTTON_ACTION_ID}"]`, SELECTORS.footerMore];
}

export function buildSteps(pluginId: string): StepDef[] {
  return [
    {
      id: "welcome",
      route: "stay",
      targets: [],
      cursor: "none",
      mock: "welcome",
      title: { ru: "Добро пожаловать в bb!", en: "Welcome to bb!" },
      body: {
        ru: "bb — это место, где вы даёте задания ИИ-агенту. Агент — это программа-помощник: он читает файлы, запускает команды и пишет ответ. За пару минут покажу главное.",
        en: "bb is where you give tasks to an AI agent. An agent is a helper program: it reads files, runs commands and writes an answer. In a couple of minutes I will show you the main parts.",
      },
      compactBody: {
        ru: "bb — это место, где вы даёте задания ИИ-агенту: программе-помощнику, которая читает файлы, запускает команды и пишет ответ. Покажу главное за пару минут.",
        en: "bb is where you give tasks to an AI agent: a helper program that reads files, runs commands and writes an answer. A short tour of the main parts.",
      },
    },
    {
      id: "threads",
      prefer: "right",
      route: "app",
      targets: [SELECTORS.threadGroups, SELECTORS.sidebarContent, SELECTORS.sidebar],
      compactTargets: [SELECTORS.sidebarTrigger],
      cursor: "none",
      mock: "threads",
      title: { ru: "Слева — ваши треды", en: "Your threads are on the left" },
      body: {
        ru: "Тред — это один разговор с агентом про одну задачу. Треды можно собирать в проекты: проект — это папка с файлами, над которой работает агент. Нажмите на тред, чтобы открыть его.",
        en: "A thread is one conversation with the agent about one task. Threads can live in projects: a project is a folder of files the agent works on. Click a thread to open it.",
      },
      compactBody: {
        ru: "Тред — это один разговор с агентом про одну задачу. Список тредов и проектов (папок с файлами) открывается этой кнопкой.",
        en: "A thread is one conversation with the agent about one task. This button opens the list of threads and projects (folders of files).",
      },
    },
    {
      id: "new-thread",
      prefer: "right",
      route: "app",
      targets: [SELECTORS.newThread, SELECTORS.newThreadAny],
      cursor: "click-compose",
      title: { ru: "Новое задание — новый тред", en: "A new task is a new thread" },
      body: {
        ru: "Чтобы начать новое задание, нажмите «Новый тред». Сейчас нажму за вас — откроется пустой разговор.",
        en: "To start a new task, click New thread. I will click it for you now, and an empty conversation opens.",
      },
      compactBody: {
        ru: "На телефоне новый тред начинается на главном экране, а ещё — кнопкой «Новый тред» в меню слева. Сейчас открою его за вас.",
        en: "On a phone a new thread starts on the home screen, or with New thread in the menu on the left. I will open it for you now.",
      },
      missing: {
        ru: "Кнопка «Новый тред» — вверху списка слева.",
        en: "New thread is at the top of the list on the left.",
      },
    },
    {
      id: "composer",
      route: "compose",
      targets: [SELECTORS.composerBox, SELECTORS.composerShell, SELECTORS.composerAny],
      cursor: "type",
      mock: "typing",
      title: { ru: "Напишите задание", en: "Write your task" },
      body: {
        ru: "Пишите обычными словами, как человеку. Отправить — клавиша Enter, новая строка — Shift + Enter. Этот пример я не отправлю и сотру.",
        en: "Write in plain words, as you would to a person. Enter sends it, Shift + Enter starts a new line. I will not send this example; I will erase it.",
      },
      compactBody: {
        ru: "Пишите обычными словами, как человеку. Отправить — кнопка со стрелкой. Этот пример я не отправлю и сотру.",
        en: "Write in plain words, as you would to a person. The arrow button sends it. I will not send this example; I will erase it.",
      },
    },
    {
      id: "model",
      route: "compose",
      targets: [SELECTORS.modelPicker, SELECTORS.modelPickerAny],
      cursor: "click",
      mock: "models",
      optional: true,
      title: { ru: "Агент и сила мысли", en: "Agent and thinking level" },
      body: {
        ru: "Здесь выбирают агента и модель (например, Claude Opus) и уровень размышлений: Low — быстро, High — дольше, но тщательнее. Обычно подходит то, что уже выбрано.",
        en: "Here you pick the agent and model (for example Claude Opus) and the thinking level: Low is fast, High is slower but more careful. What is already picked usually works.",
      },
    },
    {
      id: "account",
      route: "compose",
      targets: [SELECTORS.accountChip],
      cursor: "point",
      mock: "account",
      optional: true,
      needsPeople: true,
      title: { ru: "Чей аккаунт работает", en: "Whose account does the work" },
      body: {
        ru: "Эта плашка показывает, через чей аккаунт агента идёт работа. Треды, которые начинаете вы, работают на вашем аккаунте. Если аккаунт не подключён, bb подскажет, как это сделать.",
        en: "This chip shows whose agent account does the work. Threads you start run on your own account. If it is not connected yet, bb shows how to connect it.",
      },
    },
    {
      id: "access",
      route: "compose",
      targets: [SELECTORS.accessPicker],
      cursor: "click",
      mock: "access",
      optional: true,
      needsPeople: true,
      title: { ru: "Кто увидит этот тред", en: "Who sees this thread" },
      body: {
        ru: "Перед отправкой можно выбрать, кому виден тред: все могут писать, все могут только читать, или только вы.",
        en: "Before you send, pick who can see the thread: everyone can write, everyone can only read, or only you.",
      },
    },
    {
      id: "after-send",
      route: "compose",
      targets: [SELECTORS.composerBox, SELECTORS.composerShell, SELECTORS.composerAny],
      cursor: "none",
      mock: "timeline",
      title: { ru: "Что будет после отправки", en: "What happens after you send" },
      body: {
        ru: "Агент работает у вас на глазах: читает файлы, запускает команды, потом отвечает. Его можно остановить кнопкой «Стоп». А если дописать сообщение, пока он занят, оно встанет в очередь.",
        en: "The agent works in front of you: it reads files, runs commands, then answers. The Stop button stops it. A message you write while it is busy waits in a queue.",
      },
    },
    {
      id: "together",
      route: "back",
      targets: [SELECTORS.presence, SELECTORS.messageAuthor, SELECTORS.threadCreator],
      cursor: "none",
      mock: "together",
      needsPeople: true,
      notes: {
        [SELECTORS.threadCreator]: {
          ru: "Подсвечена аватарка у треда в списке: она показывает, кто его начал.",
          en: "The highlighted avatar next to a thread in the list shows who started it.",
        },
        [SELECTORS.messageAuthor]: {
          ru: "Подсвечена подпись над сообщением: кто его написал.",
          en: "The highlighted label above a message shows who wrote it.",
        },
      },
      title: { ru: "Работаем вместе", en: "Working together" },
      body: {
        ru: "В bb работает вся семья. Вверху треда видно, кто сейчас его смотрит, и кто печатает. Над каждым сообщением подписано, кто его написал, — и агент тоже знает, кто к нему обращается.",
        en: "The whole family uses this bb. The top of a thread shows who is looking at it and who is typing. Each message shows its author, and the agent knows who wrote to it too.",
      },
    },
    {
      id: "access-later",
      route: "back",
      targets: [SELECTORS.headerAccessButton, SELECTORS.headerAccess, SELECTORS.infoAccess, SELECTORS.rowAccess],
      cursor: "none",
      mock: "access-later",
      needsPeople: true,
      notes: {
        [SELECTORS.infoAccess]: {
          ru: "Подсвечена строка «Доступ» в панели Info: создатель треда меняет доступ здесь.",
          en: "The highlighted Access row in the Info panel is where the thread's creator changes it.",
        },
        [SELECTORS.rowAccess]: {
          ru: "Подсвечен значок у треда в списке: так видно, что тред закрыт или только для чтения.",
          en: "The highlighted icon next to a thread in the list shows that it is private or read-only.",
        },
      },
      title: { ru: "Скрыть тред или запретить писать", en: "Hide a thread or make it read-only" },
      body: {
        ru: "Доступ можно поменять и потом — в шапке своего треда или в панели Info → «Доступ». Глобус — все пишут, глаз — все только читают, замок — тред видите только вы.",
        en: "You can change access later, in the header of your thread or in Info → Access. Globe: everyone writes. Eye: everyone only reads. Lock: only you see the thread.",
      },
    },
    {
      id: "panel",
      route: "back",
      targets: [SELECTORS.panelChrome, SELECTORS.panelToggle],
      cursor: "point",
      mock: "panel",
      notes: {
        [SELECTORS.panelChrome]: {
          ru: "Сейчас панель открыта: вкладки — вверху неё, кнопка «+» добавляет новые.",
          en: "The panel is open now: its tabs are at the top, and the + button adds more.",
        },
      },
      title: { ru: "Правая панель", en: "The right panel" },
      body: {
        ru: "Эта кнопка открывает панель справа: файлы, с которыми работает агент, изменения, которые он сделал, терминал (окно для команд) и Info — сведения о треде.",
        en: "This button opens the right panel: the files the agent works with, the changes it made, a terminal (a window for commands) and Info about the thread.",
      },
    },
    {
      id: "people",
      route: "people",
      targets: [SELECTORS.peopleList, SELECTORS.peopleSettings],
      cursor: "none",
      mock: "people",
      needsPeople: true,
      title: { ru: "Люди", en: "People" },
      body: {
        ru: "В Настройках → «Люди» видно всех, кто пользуется этим bb, и кто сейчас в сети. Новых людей одобряет владелец сервера. Ниже — ваши аккаунты агентов.",
        en: "Settings → People lists everyone who uses this bb and who is online now. The server owner approves new people. Below are your agent accounts.",
      },
    },
    {
      id: "language",
      prefer: "right",
      route: "back",
      targets: [SELECTORS.languageButton],
      compactTargets: [SELECTORS.sidebarTrigger],
      cursor: "point",
      mock: "language",
      optional: true,
      title: { ru: "Язык интерфейса", en: "Interface language" },
      body: {
        ru: "Кнопка RU/EN внизу слева переключает язык интерфейса bb.",
        en: "The RU/EN button at the bottom left switches the bb interface language.",
      },
      compactBody: {
        ru: "Кнопка RU/EN внизу меню слева (откройте его этой кнопкой) переключает язык интерфейса.",
        en: "The RU/EN button at the bottom of the menu on the left (open it with this button) switches the interface language.",
      },
    },
    {
      id: "finish",
      prefer: "right",
      route: "back",
      targets: tourButtonSelectors(pluginId),
      compactTargets: [SELECTORS.sidebarTrigger],
      cursor: "point",
      mock: "finish",
      title: { ru: "Готово!", en: "That's it!" },
      body: {
        ru: "Нажмите сюда, чтобы посмотреть ещё раз. Кнопка «Обучение» — рядом с вашим профилем внизу слева. Удачи!",
        en: "Click here to watch the tour again. The Tour button sits next to your profile at the bottom left. Good luck!",
      },
      compactBody: {
        ru: "Кнопка «Обучение» — внизу меню слева, рядом с вашим профилем: откройте меню этой кнопкой и нажмите её, чтобы посмотреть ещё раз.",
        en: "The Tour button is at the bottom of the menu on the left, next to your profile: open the menu with this button and press it to watch again.",
      },
    },
  ];
}

/**
 * Steps for this person: drop the multiplayer steps when bb shows no people,
 * and the language step when the language plugin is not installed.
 */
export function selectSteps(
  steps: readonly StepDef[],
  facts: { showPeople: boolean; hasLanguageButton: boolean },
): StepDef[] {
  return steps.filter((step) => {
    if (step.needsPeople && !facts.showPeople) return false;
    if (step.id === "language" && !facts.hasLanguageButton) return false;
    return true;
  });
}
