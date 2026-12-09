import test from 'node:test';
import assert from 'node:assert/strict';
import { DICTIONARY } from '../dictionary';
import { translateTemplate } from '../templates';
import { nameSet } from '../policy';

test('browser automation: personal browser, phone mode and secure fill strings', () => {
  for (const key of [
    'Personal browser', 'Private', 'Type into the page', 'Answer', 'Back to bb', 'Show address',
    'Show as on a phone', 'Show as on a computer', 'Phone', 'Computer', 'Keyboard', 'Reload', 'Back',
    "This is another person's browser. Only they can see and use it.",
    'The agent types this straight into the page in your browser. It never sees it, and the chat does not keep it.',
    "Only the browser's person can answer this.",
  ]) assert.ok(DICTIONARY[key] && /[А-Яа-яЁё]/.test(DICTIONARY[key]!), key);
  const names = nameSet([]);
  const ctx = { userNames: new Set(['Анна']), generic: false };
  assert.equal(translateTemplate('The agent asks for: Пароль от ozon.ru', names, ctx), 'Агент просит: Пароль от ozon.ru');
  assert.equal(translateTemplate('Only Анна can answer this: it goes into their browser.', names, ctx), 'Ответить может только Анна: это вводится в его браузер.');
  assert.equal(
    translateTemplate('The agent types this straight into bank.test in your browser. It never sees it, and the chat does not keep it.', names, ctx),
    'Агент введёт это прямо на bank.test в вашем браузере. Сам он значение не увидит, и чат его не сохранит.',
  );
  assert.equal(translateTemplate('The agent is waiting for Код из SMS', names, ctx), 'Агент ждёт: Код из SMS');
  assert.equal(translateTemplate('Код из SMS has been entered', names, ctx), 'Код из SMS: введено');
  assert.equal(translateTemplate('Код из SMS was typed into bank.test', names, ctx), 'Код из SMS: введено на bank.test');
  assert.equal(translateTemplate('Код из SMS was typed into the page', names, ctx), 'Код из SMS: введено на странице');
});
