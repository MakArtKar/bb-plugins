import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { RussianDOM, type Transport } from '../dom';
import { DICTIONARY } from '../dictionary';
import { GENERATED_DICTIONARY } from '../dictionary.generated';
import { languageStore } from '../language';

const wait = (ms = 250) => new Promise(resolve => setTimeout(resolve, ms));
function fixture(html: string, options: { url?: string; userNames?: string[] } = {}) {
  const dom = new JSDOM(`<body>${html}</body>`, { url: options.url ?? 'http://localhost/projects/p/threads/t' });
  const calls: string[][] = [];
  const controller = new RussianDOM(dom.window.document);
  const transport: Transport = {
    bootstrap: async () => ({ names: ['Custom Named Plugin'], userNames: options.userNames ?? [], enabled: true, online: true }),
    translate: async texts => { calls.push(texts); return { translations: Object.fromEntries(texts.map(text => [text, `Перевод: ${text}`])), retryAt: 0, error: null }; },
    report: async () => {},
  };
  return { doc: dom.window.document, controller, transport, calls, close() { controller.dispose(); dom.window.close(); } };
}
const cyrillic = /[А-Яа-яЁё]/u;

test('the dictionary covers the app chrome named in the brief', () => {
  assert.ok(Object.keys(GENERATED_DICTIONARY).length > 3000, 'generated dictionary is complete');
  const expected: Record<string, string> = {
    'Everyone can write': 'Все могут писать', 'Everyone can read': 'Все могут читать', 'Only me': 'Только я',
    Low: 'Низкий', Medium: 'Средний', High: 'Высокий', 'Extra High': 'Очень высокий', Max: 'Максимальный',
    People: 'Участники', here: 'здесь', idle: 'неактивен', typing: 'печатает', 'Waiting for approval': 'Ожидает подтверждения',
    Settings: 'Настройки', 'New thread': 'Новый тред', 'Interface language (RU/EN)': 'Язык интерфейса (RU/EN)',
  };
  for (const [en, ru] of Object.entries(expected)) assert.equal(DICTIONARY[en], ru, en);
  for (const en of ['Archive', 'Copy link', 'Search threads', 'Plugins', 'Skills', 'Automations', 'Report a bug', 'Mobile apps', 'Customize footer', 'Pinned', 'Projects', 'Rename', 'Delete', 'Machines', 'Appearance', 'Keyboard shortcuts']) {
    if (!(en in DICTIONARY)) continue; // not every label exists in every bb build
    assert.match(DICTIONARY[en]!, cyrillic, en);
  }
  // Translations keep the names and code that the English contains.
  for (const [en, ru] of Object.entries(GENERATED_DICTIONARY)) {
    for (const keep of ['GitHub', 'Claude Code', 'Codex', 'Tailscale', 'getbb.app']) if (en.includes(keep)) assert.ok(ru.includes(keep), `${en} → ${ru}`);
    for (const code of en.match(/`[^`]+`/g) ?? []) assert.ok(ru.includes(code), `${en} → ${ru}`);
  }
});

test('short labels, buttons, menus, tabs, badges and attributes are translated', async () => {
  const f = fixture(`<nav><button title="Settings" aria-label="New thread">New thread</button></nav>
    <div role="menu"><div role="menuitem">Only me</div><div role="menuitem">Everyone can read</div><div role="menuitem">Everyone can write</div></div>
    <div role="tablist"><button role="tab">Low</button><button role="tab">High</button><button role="tab">Max</button></div>
    <span class="badge">idle</span><input placeholder="Search..." value="Settings"><img alt="Settings" src="x.png">`);
  try {
    await f.controller.connect(f.transport); await wait();
    const button = f.doc.querySelector('nav button')!;
    assert.equal(button.textContent, 'Новый тред'); assert.equal(button.getAttribute('title'), 'Настройки'); assert.equal(button.getAttribute('aria-label'), 'Новый тред');
    assert.deepEqual([...f.doc.querySelectorAll('[role=menuitem]')].map(e => e.textContent), ['Только я', 'Все могут читать', 'Все могут писать']);
    assert.deepEqual([...f.doc.querySelectorAll('[role=tab]')].map(e => e.textContent), ['Низкий', 'Высокий', 'Максимальный']);
    assert.equal(f.doc.querySelector('.badge')!.textContent, 'неактивен');
    assert.equal(f.doc.querySelector('input')!.getAttribute('placeholder'), 'Поиск…');
    assert.equal((f.doc.querySelector('input') as HTMLInputElement).value, 'Settings');
    assert.equal(f.doc.querySelector('img')!.getAttribute('alt'), 'Настройки');
    assert.deepEqual(f.calls, [], 'dictionary strings never go to the network');
  } finally { f.close(); }
});

test('exclusion zones stay untouched and nothing from them is sent', async () => {
  const zones = [
    '<div data-message-column><p>Settings</p><p>Please translate this private message for me now.</p></div>',
    '<div data-markdown-preview><p>Settings</p></div>',
    '<pre>Settings</pre>', '<code>Settings</code>', '<div class="xterm">Settings</div>', '<div class="monaco-editor">Settings</div>',
    '<div class="cm-editor">Settings</div>', '<div data-terminal>Settings</div>', '<div role="tree"><span>Settings</span></div>',
    '<div data-path="src/Settings"><span>Settings</span></div>', '<textarea>Settings</textarea>', '<div contenteditable="true">Settings</div>',
    '<div class="ProseMirror">Settings</div>', '<span class="bb-thread-title"><span>Settings</span></span>',
    '<a data-sidebar-thread-id="thr_1" href="/threads/thr_1"><span>Settings</span></a>', '<div data-sidebar-section-id="p1"><span>Settings</span></div>',
    '<span data-prompt-mention>Settings</span>', '<span translate="no">Settings</span>', '<span data-bb-russian-skip>Settings</span>',
    '<span class="font-mono">Settings</span>', '<div data-queued-message-row><span>Settings</span></div>',
  ];
  const f = fixture(zones.map((z, i) => `<section id="z${i}">${z}</section>`).join(''));
  try {
    await f.controller.connect(f.transport); await wait();
    zones.forEach((_, i) => assert.ok(f.doc.getElementById(`z${i}`)!.textContent!.includes('Settings'), zones[i]));
    assert.deepEqual(f.calls, []);
  } finally { f.close(); }
});

test('buttons inside name rows and messages keep their labels translated, names stay', async () => {
  const f = fixture(`<div data-sidebar-section-id="p1"><span>Settings</span><button aria-label="Archive">Archive</button></div>
    <div data-message-column><p>Archive</p><button aria-label="Copy">x</button></div>`);
  try {
    await f.controller.connect(f.transport); await wait();
    const row = f.doc.querySelector('[data-sidebar-section-id]')!;
    assert.equal(row.querySelector('span')!.textContent, 'Settings');
    assert.equal(row.querySelector('button')!.textContent, DICTIONARY.Archive);
    assert.equal(f.doc.querySelector('[data-message-column] p')!.textContent, 'Archive');
    assert.equal(f.doc.querySelector('[data-message-column] button')!.getAttribute('aria-label'), DICTIONARY.Copy ?? 'Copy');
  } finally { f.close(); }
});

test('user names from the server and the window are never replaced', async () => {
  const f = fixture('<button>Settings</button><span class="person">Max</span><span class="thread">Archive</span>', { userNames: ['Settings'] });
  try {
    await f.controller.connect(f.transport); await wait();
    assert.equal(f.doc.querySelector('button')!.textContent, 'Settings');
    assert.equal(f.doc.querySelector('.person')!.textContent, 'Максимальный');
    // A person called Max and a thread called Archive appear: the window protects them.
    f.controller.setClientNames(['Max', 'Archive']); await wait();
    assert.equal(f.doc.querySelector('.person')!.textContent, 'Max');
    assert.equal(f.doc.querySelector('.thread')!.textContent, 'Archive');
  } finally { f.close(); }
});

test('the timeline gets local translations only; prose there is never sent', async () => {
  const f = fixture(`<div data-timeline-items><div><span class="animate-shine">Waiting for approval</span><span> to run</span><span class="font-medium">rm -rf build</span></div>
    <p class="text-muted-foreground">An English paragraph that looks like prose and must stay local.</p></div>`);
  try {
    await f.controller.connect(f.transport); await wait();
    assert.equal(f.doc.querySelector('.animate-shine')!.textContent, 'Ожидает подтверждения');
    assert.equal(f.doc.querySelector('.font-medium')!.textContent, 'rm -rf build');
    assert.equal(f.doc.querySelector('p')!.textContent, 'An English paragraph that looks like prose and must stay local.');
    assert.deepEqual(f.calls, []);
  } finally { f.close(); }
});

test('plugin UIs get the dictionary but no network and no generic patterns', async () => {
  const f = fixture(`<div data-bb-plugin-root data-bb-plugin="tasks"><button>Cancel</button><span class="title">Open Quarterly Report</span>
    <p class="text-muted-foreground">A user-written task description that must never leave the window.</p></div>`);
  try {
    await f.controller.connect(f.transport); await wait();
    assert.equal(f.doc.querySelector('button')!.textContent, 'Отмена');
    assert.equal(f.doc.querySelector('.title')!.textContent, 'Open Quarterly Report');
    assert.deepEqual(f.calls, []);
  } finally { f.close(); }
});

test('split JSX text ({count} threads) is translated as one string and follows updates', async () => {
  const f = fixture('<span id="count"></span>');
  try {
    const span = f.doc.getElementById('count')!;
    const n = f.doc.createTextNode('3'), word = f.doc.createTextNode(' threads');
    span.append(n, word);
    await f.controller.connect(f.transport); await wait();
    assert.equal(span.textContent, '3 треда');
    n.nodeValue = '5'; await wait();
    assert.equal(span.textContent, '5 тредов');
    f.controller.setLanguage('en');
    assert.equal(span.textContent, '5 threads'); assert.equal(n.nodeValue, '5'); assert.equal(word.nodeValue, ' threads');
  } finally { f.close(); }
});

test('the RU/EN toggle restores every original instantly and translates again', async () => {
  const f = fixture('<button title="Settings">Settings</button><div role="tooltip">Waiting for approval</div><p class="text-muted-foreground">Read archived files automatically.</p>', { url: 'http://localhost/settings' });
  try {
    const button = f.doc.querySelector('button')!; let clicks = 0; button.addEventListener('click', () => clicks++);
    await f.controller.connect(f.transport); await wait();
    assert.equal(button.textContent, 'Настройки'); assert.equal(button.title, 'Настройки');
    assert.equal(f.doc.querySelector('p')!.textContent, 'Перевод: Read archived files automatically.');
    f.controller.setLanguage('en');
    assert.equal(button.textContent, 'Settings'); assert.equal(button.title, 'Settings');
    assert.equal(f.doc.querySelector('[role=tooltip]')!.textContent, 'Waiting for approval');
    assert.equal(f.doc.querySelector('p')!.textContent, 'Read archived files automatically.');
    // New UI while EN is on stays English.
    const extra = f.doc.createElement('button'); extra.textContent = 'Cancel'; f.doc.body.append(extra); await wait();
    assert.equal(extra.textContent, 'Cancel');
    const sent = f.calls.length;
    f.controller.setLanguage('ru'); await wait();
    assert.equal(button.textContent, 'Настройки'); assert.equal(extra.textContent, 'Отмена');
    assert.equal(f.doc.querySelector('p')!.textContent, 'Перевод: Read archived files automatically.');
    assert.equal(f.calls.length, sent, 'cached translations are reused');
    button.click(); assert.equal(clicks, 1);
  } finally { f.close(); }
});

test('the language store toggles and notifies with the source', () => {
  const seen: string[] = [];
  const stop = languageStore.subscribe(source => seen.push(`${source}:${languageStore.get()}`));
  const start = languageStore.get();
  languageStore.toggle(); languageStore.toggle();
  languageStore.set(start, 'server');
  stop();
  assert.equal(languageStore.get(), start);
  assert.deepEqual(seen.slice(0, 2), [`user:${start === 'ru' ? 'en' : 'ru'}`, `user:${start}`]);
});
