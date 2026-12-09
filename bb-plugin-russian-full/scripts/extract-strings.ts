/**
 * Extract user-visible English strings from the bb app source.
 *
 *   npx tsx scripts/extract-strings.ts <bb-source-root> [--out i18n/strings.en.json]
 *
 * It scans the app, the shared UI packages and the app code of bundled
 * plugins with the TypeScript parser and keeps:
 * - JSX text and string literals rendered as JSX children;
 * - string props and object properties named like UI copy (label, title,
 *   tooltip, placeholder, description, aria-label, ariaLabel, text, emptyText…);
 * - toast/confirm messages, `segment("…")` title parts of the timeline;
 * - return values of functions named like `…Label`, `…Title`, `…Text`;
 * - values of constants named like `…_LABELS`, `…_TITLES`, `…_COPY`.
 * Template literals and JSX with interpolations become patterns with
 * `{name}` slots. Tests, stories, fixtures and mocks are skipped.
 *
 * Then it compares the result with i18n/ru.json and i18n/patterns.ru.json
 * and writes the strings that still have no translation to
 * i18n/missing.en.json. Translate them, then run scripts/build-dictionary.ts.
 */
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import ts from 'typescript';

const UI_PROPS = new Set([
  'label', 'title', 'tooltip', 'placeholder', 'description', 'aria-label', 'ariaLabel', 'text', 'emptyText',
  'alt', 'aria-description', 'subtitle', 'heading', 'hint', 'helperText', 'helpText', 'emptyTitle', 'emptyDescription',
  'emptyMessage', 'emptyLabel', 'confirmLabel', 'cancelLabel', 'actionLabel', 'submitLabel', 'buttonLabel', 'mobileTitle',
  'caption', 'summary', 'detail', 'details', 'message', 'body', 'note', 'badge', 'shortLabel', 'menuLabel', 'tooltipText',
  'loadingLabel', 'loadingText', 'errorText', 'errorMessage', 'successMessage', 'confirmText', 'cancelText', 'okLabel',
  'primaryLabel', 'secondaryLabel', 'title_', 'displayName', 'groupLabel', 'sectionTitle', 'srLabel', 'name',
  'pendingLabel', 'idleLabel', 'busyLabel', 'savingLabel', 'savedLabel', 'statusLabel', 'statusText', 'reason',
  'warning', 'explanation', 'prompt', 'question', 'emptyStateTitle', 'emptyStateDescription', 'notice',
]);
/** Props whose single lowercase token is almost always an identifier, not copy. */
const STRICT_PROPS = new Set(['name', 'text', 'body', 'message', 'detail', 'details', 'reason', 'prompt', 'note', 'badge', 'summary', 'displayName']);
const UI_CALLS = new Set(['toast', 'success', 'error', 'info', 'warning', 'message', 'loading', 'confirm', 'alert', 'segment', 'pluralize']);
const FUNCTION_NAME = /(?:label|title|text|description|placeholder|tooltip|copy|message|caption|heading|summary|hint|status|verb|noun|phrase|helper)s?$/i;
const CONST_NAME = /(?:labels?|titles?|texts?|copy|descriptions?|messages?|placeholders?|tooltips?|captions?|hints?|options|choices|verbs|nouns|phrases|strings)$/i;

type Origin = { file: string; line: number; kind: string };
const exact = new Map<string, Origin[]>();
const patterns = new Map<string, Origin[]>();

function normalize(text: string): string { return text.replace(/\s+/gu, ' ').trim(); }

/** True when the string reads like UI copy rather than an id, class list, path or code. */
function looksLikeCopy(raw: string, strict: boolean): boolean {
  const text = normalize(raw);
  if (text.length < 2 || text.length > 600) return false;
  if (!/[A-Za-z]{2}/.test(text)) return false;
  if (/[А-Яа-яЁё]/.test(text)) return false;
  if (/^(?:https?:|mailto:|\/|\.\/|\.\.\/|~\/|#|@\/|data:)/.test(text)) return false;
  if (/^[a-z][\w-]*(?:[./:][\w-]+)+$/.test(text)) return false; // ids like a.b, a:b, a/b
  if (/^[A-Z0-9_]+$/.test(text) && text.length > 3 && text.includes('_')) return false; // CONSTANT_NAMES
  if (/^[\w-]+\.(?:tsx?|jsx?|json|md|css|svg|png|sh|py|ya?ml)$/.test(text)) return false;
  if (/[{};]\s*$|=>|\(\)\s*\{|^import |^export |\bfunction\b|className=/.test(text)) return false;
  // Tailwind / class lists: every token is a utility-looking word and at least one has '-' or ':'.
  const tokens = text.split(' ');
  if (tokens.every(t => /^[!a-z0-9:\-[\]/.%#()_&>*~@=,]+$/.test(t)) && tokens.some(t => /[-:[]/.test(t))) return false;
  if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(text)) return false; // camelCase identifier
  if (/^[a-z0-9]+(?:[_-][a-z0-9]+)+$/.test(text)) return false; // snake_case / kebab-case id
  if (strict && /^[a-z][\w-]*$/.test(text)) return false; // lowercase single token in a prop/const
  if (/^(?:true|false|null|undefined|none|auto|inherit|default|string|number|boolean|object)$/.test(text)) return false;
  if (/^[A-Z]{1,3}$/.test(text)) return false; // tiny abbreviations and shortcut keys
  if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(text)) return false;
  return true;
}

function add(map: Map<string, Origin[]>, text: string, origin: Origin) {
  const key = normalize(text);
  const list = map.get(key) ?? [];
  if (list.length < 3) list.push(origin);
  map.set(key, list);
}

function slotName(expr: ts.Expression, sf: ts.SourceFile): string {
  let node: ts.Node = expr;
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) node = node.expression;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return callee.text;
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  }
  if (ts.isElementAccessExpression(node)) return slotName(node.expression, sf);
  return 'value';
}

function fromTemplate(node: ts.TemplateExpression, sf: ts.SourceFile): string {
  let out = node.head.text;
  for (const span of node.templateSpans) out += `{${slotName(span.expression, sf)}}` + span.literal.text;
  return out;
}

/** Record string literals, conditional branches and templates found in an expression. */
function collectExpr(expr: ts.Expression | undefined, sf: ts.SourceFile, file: string, kind: string, strict: boolean, depth = 0) {
  if (!expr || depth > 4) return;
  const origin = { file, line: sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1, kind };
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    if (looksLikeCopy(expr.text, strict)) add(exact, expr.text, origin);
  } else if (ts.isTemplateExpression(expr)) {
    const pattern = fromTemplate(expr, sf);
    const literal = pattern.replace(/\{[^}]+\}/g, ' ');
    if (looksLikeCopy(literal, false) && /[A-Za-z]{3}/.test(literal)) add(patterns, pattern, origin);
  } else if (ts.isConditionalExpression(expr)) {
    collectExpr(expr.whenTrue, sf, file, kind, strict, depth + 1);
    collectExpr(expr.whenFalse, sf, file, kind, strict, depth + 1);
  } else if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(expr.operatorToken.kind)) {
    collectExpr(expr.right, sf, file, kind, strict, depth + 1);
    if (expr.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) collectExpr(expr.left, sf, file, kind, strict, depth + 1);
  } else if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    collectExpr(expr.expression, sf, file, kind, strict, depth + 1);
  } else if (ts.isArrayLiteralExpression(expr)) {
    for (const el of expr.elements) collectExpr(el as ts.Expression, sf, file, kind, strict, depth + 1);
  } else if (ts.isObjectLiteralExpression(expr) && depth < 3) {
    for (const prop of expr.properties) if (ts.isPropertyAssignment(prop)) collectExpr(prop.initializer, sf, file, kind, strict, depth + 1);
  }
}

function propName(name: ts.PropertyName | ts.JsxAttributeName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isJsxNamespacedName?.(name)) return `${name.namespace.text}:${name.name.text}`;
  return null;
}

/** Children of one JSX element as a pattern: `{count} threads` → "{count} threads". */
function jsxChildrenPattern(children: ts.NodeArray<ts.JsxChild>, sf: ts.SourceFile): string | null {
  let out = '';
  let hasText = false, hasSlot = false;
  for (const child of children) {
    if (ts.isJsxText(child)) { out += child.text; if (/[A-Za-z]{2}/.test(child.text)) hasText = true; }
    else if (ts.isJsxExpression(child)) {
      if (!child.expression) continue;
      if (ts.isStringLiteral(child.expression)) { out += child.expression.text; continue; }
      hasSlot = true; out += `{${slotName(child.expression, sf)}}`;
    } else return null; // nested elements: rendered as separate nodes
  }
  return hasText && hasSlot ? normalize(out) : null;
}

function visit(node: ts.Node, sf: ts.SourceFile, file: string, enclosingFn: string | null) {
  const line = () => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  if (ts.isJsxText(node)) {
    const text = normalize(node.text);
    if (text && looksLikeCopy(text, false)) add(exact, text, { file, line: line(), kind: 'jsx-text' });
  } else if (ts.isJsxElement(node)) {
    const pattern = jsxChildrenPattern(node.children, sf);
    if (pattern) add(patterns, pattern, { file, line: line(), kind: 'jsx-pattern' });
    for (const child of node.children) if (ts.isJsxExpression(child) && child.expression) collectExpr(child.expression, sf, file, 'jsx-child', false);
  } else if (ts.isJsxAttribute(node)) {
    const name = propName(node.name);
    if (name && UI_PROPS.has(name) && node.initializer) {
      const init = node.initializer;
      if (ts.isStringLiteral(init)) { if (looksLikeCopy(init.text, STRICT_PROPS.has(name))) add(exact, init.text, { file, line: line(), kind: `prop:${name}` }); }
      else if (ts.isJsxExpression(init) && init.expression) collectExpr(init.expression, sf, file, `prop:${name}`, STRICT_PROPS.has(name));
    }
  } else if (ts.isPropertyAssignment(node)) {
    const name = propName(node.name);
    if (name && UI_PROPS.has(name)) collectExpr(node.initializer, sf, file, `field:${name}`, true);
  } else if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
    const owner = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? callee.expression.text : null;
    const isToast = name === 'toast' || owner === 'toast';
    if (name && (isToast || (UI_CALLS.has(name) && !['success', 'error', 'info', 'warning', 'message', 'loading'].includes(name))) && node.arguments[0]) {
      collectExpr(node.arguments[0], sf, file, `call:${name}`, name !== 'segment');
    }
  } else if (ts.isReturnStatement(node) && enclosingFn && FUNCTION_NAME.test(enclosingFn) && node.expression) {
    collectExpr(node.expression, sf, file, `return:${enclosingFn}`, false);
  } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const name = node.name.text;
    let init: ts.Expression = node.initializer;
    while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
    if (CONST_NAME.test(name) && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init) || ts.isStringLiteral(init))) collectExpr(init, sf, file, `const:${name}`, true);
    if (FUNCTION_NAME.test(name) && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      if (!ts.isBlock(init.body)) collectExpr(init.body as ts.Expression, sf, file, `return:${name}`, false);
      ts.forEachChild(init, child => visit(child, sf, file, name));
      return;
    }
  }
  let fnName = enclosingFn;
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) fnName = node.name.text;
  else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) fnName = enclosingFn;
  ts.forEachChild(node, child => visit(child, sf, file, fnName));
}

const SKIP_DIR = /(?:^|\/)(?:node_modules|dist|build|coverage|__tests__|__mocks__|test|tests|testing|fixtures|e2e|stories|storybook|generated|scripts|cli|skills|db|migrations)(?:\/|$)/;
const SKIP_FILE = /\.(?:test|spec|stories|story|fixture|fixtures|mock|mocks|d)\.(?:tsx?|mts)$|(?:test-setup|vitest\.[\w.]+|setupTests|test-fixtures|test-utils|testing)\.tsx?$/;

function walk(dir: string, accept: (path: string) => boolean, out: string[]) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) { if (!SKIP_DIR.test(entry)) walk(path, accept, out); }
    else if (/\.(?:tsx|ts)$/.test(entry) && !SKIP_FILE.test(entry) && accept(path)) out.push(path);
  }
}

function sourceFiles(root: string): string[] {
  const files: string[] = [];
  walk(join(root, 'apps/app/src'), () => true, files);
  walk(join(root, 'packages/shared-ui/src'), () => true, files);
  walk(join(root, 'packages/core-ui/src'), () => true, files);
  walk(join(root, 'packages/thread-view/src'), () => true, files);
  const plugins = join(root, 'plugins');
  for (const plugin of existsSync(plugins) ? readdirSync(plugins) : []) {
    const dir = join(plugins, plugin);
    if (!statSync(dir).isDirectory()) continue;
    // All .tsx files of a plugin are UI. Plain .ts files count when they sit in app code.
    walk(dir, path => path.endsWith('.tsx') || /\/(?:app|src\/app|components|views|ui|editor|shell|shared)(?:\/|\.ts$)|\/app[\w-]*\.ts$/.test(relative(dir, path).replace(/^/, '/')), files);
  }
  return files.sort();
}

function main() {
  const args = process.argv.slice(2);
  const root = resolve(args.find(a => !a.startsWith('--')) ?? process.env.BB_SOURCE ?? '.');
  const outIndex = args.indexOf('--out');
  const here = dirname(new URL(import.meta.url).pathname);
  const out = resolve(outIndex >= 0 ? args[outIndex + 1]! : join(here, '../i18n/strings.en.json'));
  const files = sourceFiles(root);
  for (const path of files) {
    const text = readFileSync(path, 'utf8');
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    visit(sf, sf, relative(root, path), null);
  }
  mkdirSync(dirname(out), { recursive: true });
  const sorted = (map: Map<string, Origin[]>) => Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.map(o => `${o.file}:${o.line} ${o.kind}`)]));
  writeFileSync(out, JSON.stringify({ source: 'bb app UI', files: files.length, exact: sorted(exact), patterns: sorted(patterns) }, null, 1) + '\n');
  // Compare with the reviewed translations: list what still needs a translator.
  const report: string[] = [];
  const missing: Record<string, string[]> = {};
  for (const [file, map] of [['ru.json', exact], ['patterns.ru.json', patterns]] as const) {
    const path = join(dirname(out), file);
    if (!existsSync(path)) continue;
    const ru = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string | null>;
    missing[file] = [...map.keys()].filter(k => !(k in ru)).sort();
    report.push(`${file}: ${missing[file]!.length} without translation`);
  }
  writeFileSync(join(dirname(out), 'missing.en.json'), JSON.stringify(missing, null, 1) + '\n');
  console.log(`files: ${files.length}, exact strings: ${exact.size}, patterns: ${patterns.size}${report.length ? `; ${report.join(', ')}` : ''}`);
  console.log(`written: ${relative(process.cwd(), out)}`);
}

main();
