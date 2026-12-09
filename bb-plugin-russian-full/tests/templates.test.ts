import test from 'node:test';
import assert from 'node:assert/strict';
import { translateTemplate, compilePattern, renderPattern, pluralRu } from '../templates';
import { GENERATED_PATTERNS } from '../patterns.generated';
import { nameSet } from '../policy';
test('UI templates preserve exact product names and do not infer unknown names', () => {
  const names = nameSet(['Account Pooler', 'russian', 'ВВ РУС']);
  assert.equal(translateTemplate('Disable Account Pooler', names), 'Отключить Account Pooler');
  assert.equal(translateTemplate('Disable russian', names), 'Отключить russian');
  assert.equal(translateTemplate('Open Account Pooler details', names), 'Открыть сведения: Account Pooler');
  assert.equal(translateTemplate('New thread in ВВ РУС', names), 'Новый тред в ВВ РУС');
  assert.equal(translateTemplate('Disable unknown object', names), null);
});
test('multiplayer access, presence and typing templates', () => {
  const ctx = { userNames: new Set(['Anna']) };
  const names = nameSet([]);
  assert.equal(translateTemplate('Read-only: only Anna can write', names, ctx), 'Только чтение: писать может только Anna');
  assert.equal(translateTemplate('Read-only: only you can write', names, ctx), 'Только чтение: писать можете только вы');
  assert.equal(translateTemplate('Private: only its creator can see it', names, ctx), 'Личный: видит только автор');
  assert.equal(translateTemplate('Only Anna can write', names, ctx), 'Писать может только Anna');
  assert.equal(translateTemplate('Anna is typing', names, ctx), 'Anna печатает');
  assert.equal(translateTemplate('Anna and Bob are typing', names, ctx), 'Anna и Bob печатают');
  assert.equal(translateTemplate('Anna and 3 others are typing', names, ctx), 'Anna и ещё 3 печатают');
  assert.equal(translateTemplate('4 here', names, ctx), 'Здесь: 4');
});
test('counts use Russian plural forms; relative times are local', () => {
  const names = nameSet([]);
  assert.equal(translateTemplate('1 thread', names), '1 тред');
  assert.equal(translateTemplate('2 threads', names), '2 треда');
  assert.equal(translateTemplate('5 threads', names), '5 тредов');
  assert.equal(translateTemplate('11 files', names), '11 файлов');
  assert.equal(translateTemplate('21 files', names), '21 файл');
  assert.equal(translateTemplate('5m ago', names), '5 мин назад');
  assert.equal(translateTemplate('3h ago', names), '3 ч назад');
  assert.equal(translateTemplate('2 days ago', names), '2 дня назад');
  assert.equal(translateTemplate('Dec 8', names), '8 дек.');
  assert.equal(pluralRu(1.5, ['час', 'часа', 'часов']), 'часа');
});
test('generated patterns keep slots, translate UI-word slots and pick plural forms', () => {
  const ctx = { userNames: new Set<string>() };
  const p = compilePattern('{count} threads selected', '{count} {count:тред выбран|треда выбрано|тредов выбрано}')!;
  assert.equal(renderPattern(p, '3 threads selected', ctx), '3 треда выбрано');
  assert.equal(renderPattern(p, '1 threads selected', ctx), '1 тред выбран');
  const label = compilePattern('Show {label} in footer', 'Показывать {label} в нижней панели')!;
  assert.equal(renderPattern(label, 'Show Settings in footer', ctx), 'Показывать Настройки в нижней панели');
  // A user name in a UI-word slot stays as is.
  assert.equal(renderPattern(label, 'Show Settings in footer', { userNames: new Set(['Settings']) }), 'Показывать Settings в нижней панели');
  // A slot that holds content may not be dropped.
  const drop = compilePattern('Open {name} now', 'Открыть сейчас')!;
  assert.equal(renderPattern(drop, 'Open Anna now', ctx), null);
  // A plural slot must be numeric.
  assert.equal(renderPattern(p, 'many threads selected', ctx), null);
  // Russian may not invent slots.
  assert.equal(compilePattern('Open {name}', 'Открыть {other}'), null);
});
test('generic patterns stay out of user-data zones and never swallow sentences', () => {
  const generic = Object.entries(GENERATED_PATTERNS).find(([en]) => /^Open \{\w+\}$/.test(en));
  if (!generic) return;
  const names = nameSet([]);
  assert.ok(translateTemplate('Open Notes', names, { userNames: new Set(), generic: true }));
  assert.equal(translateTemplate('Open Notes', names, { userNames: new Set(), generic: false }), null);
  assert.equal(translateTemplate('Open the settings page to configure your account', names, { userNames: new Set(), generic: true }), null);
});
