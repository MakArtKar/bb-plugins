import { DICTIONARY } from './dictionary';
import { nameSet, normalize, isProse, letterId, preservesFragments } from './policy';
import { translateTemplate } from './templates';
import { decodeInline } from './inline';

/**
 * Translates the bb window in place. Fork of RussianDOM from bb-plugin-russian
 * (MIT, Vitalli Fotich). Differences:
 * - every eligible text node and UI attribute goes through the local
 *   dictionary and templates, including short labels, buttons and menus;
 * - adjacent text nodes (`{count} threads` in JSX) are translated as one string;
 * - the online fallback stays for long unknown sentences in core chrome only;
 * - a language switch (ru/en) restores the originals without a reload.
 */
export type Language = 'ru' | 'en';
/** names: protected in online translation; userNames: never replaced; preserve: the custom exceptions, kept even inside dictionary strings. */
export type Bootstrap = { names: string[]; userNames: string[]; preserve?: string[]; enabled: boolean; online: boolean };
export type BatchResult = { translations: Record<string, string>; retryAt: number; error: string | null };
export type Transport = { bootstrap(): Promise<Bootstrap>; translate(texts: string[]): Promise<BatchResult>; report(stats: LocalStats): Promise<unknown> };
export type LocalStats = { translated: number; pending: number; missing: number; active: boolean };
type RecordState = { original: string; translated: string; key: string };
type InlineRun = { node: Text; original: string; expected: string; fixed: boolean };
type InlineSnapshot = { runs: InlineRun[]; markers: string[] };
type Target = { node: Text | Element; attribute?: string; source: string; key: string; inline?: InlineSnapshot };
/** skip: never touch; local: dictionary and templates only; full: local, then the online fallback. */
type Zone = 'skip' | 'local' | 'full';

export const ATTRS = ['title', 'aria-label', 'placeholder', 'data-placeholder', 'aria-description', 'alt'];
const FIELD_ATTRS = new Set(['title', 'aria-label', 'placeholder', 'data-placeholder', 'aria-description']);
export const SKIP = '[translate="no"],[data-bb-russian-skip],[data-bb-russian-full-skip]';
/**
 * Never translated, text or attributes: code, editors, terminals, previews,
 * thread titles, mentions and plugin content areas. Verified against the
 * bb multiplayer fork (apps/app/src and bundled plugins, SDK 0.6.219).
 */
export const HARD = [
  'script', 'style', 'noscript', 'code', 'pre', 'samp', 'kbd', 'textarea', 'svg', 'canvas', 'iframe', 'webview', 'video', 'audio',
  '[contenteditable]:not([contenteditable="false"])', '[role="textbox"]', '.ProseMirror', '.tiptap',
  '.monaco-editor', '.xterm', '.cm-editor', '[data-terminal]', '[data-code]', '[data-code-fence-reserved]',
  '[data-markdown-preview]', '[data-file-preview-scroll-container]', '[data-source-code]', '[data-diff]',
  '.bb-thread-title', '[data-thread-title]', '[data-prompt-mention]', '[data-thread-mention]', '[data-task-mention]',
  '[data-queued-message-inline-editor]', '[data-bb-tasks-editor-styles]', '[data-bb-simple-notes-styles]',
  '[data-automation-prompt-readonly-shell]', '[data-automation-script-scroll]', '[data-path]',
  '[role="tree"]', '[role="treegrid"]', SKIP,
].join(',');
/** User and agent messages: text stays; only labels of their buttons translate. */
export const MESSAGE = '[data-message-column],[data-queued-message-row]';
/** Elements that hold a user-chosen name. Text inside stays, except in their own buttons. */
export const NAMES = '[data-sidebar-thread-id],[data-sidebar-section-id],[data-sidebar-thread-shortcut-target],a[href*="/threads/"],a[href*="/projects/"],a[href*="?author="]';
const BUTTONISH = 'button,[role="button"],[role="menuitem"],[role="tab"],[role="option"],[role="switch"],[role="checkbox"]';
const PROSE_STYLE = 'p,small,label,[role="tooltip"],[role="alert"],[role="status"],[aria-describedby],.text-muted-foreground,.text-subtle-foreground';
const INLINE_BLOCK = 'p,small,label,[role="tooltip"],.text-muted-foreground';

export class RussianDOM {
  private textRecords = new Map<Text, RecordState>();
  private attrRecords = new Map<Element, Map<string, RecordState>>();
  private cache = new Map<string, string>();
  private localCache = new Map<string, string | null>();
  private names = nameSet([]);
  private serverUserNames = new Set<string>();
  private preserve: string[] = [];
  private clientNames = new Set<string>();
  private userNames = new Set<string>();
  private pending = new Map<string, Set<Target>>();
  private retry = new Map<string, number>();
  private observer: MutationObserver | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private enabled = false;
  private configured = false;
  private language: Language = 'ru';
  private online = true;
  private disposed = false;
  private revision = 0;
  private bootstrapVersion = 0;
  private flushing = false;
  private transport: Transport | null = null;
  private roots = new Set<Node>();
  private inlineSeen = new Set<Element>();
  private runSeen = new Set<Text>();
  private listeners = new Set<() => void>();
  private stats: LocalStats = { translated: 0, pending: 0, missing: 0, active: false };
  constructor(private doc: Document, private dictionary: Record<string, string> = DICTIONARY) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getStats = () => this.stats;
  getLanguage = () => this.language;
  async connect(transport: Transport) {
    this.transport = transport;
    await this.configure();
    if (!this.disposed && !this.refreshTimer) this.refreshTimer = setInterval(() => { void this.configure(); }, 60000);
  }
  async configure() {
    const version = ++this.bootstrapVersion;
    try {
      const config = await this.transport?.bootstrap();
      if (!config || this.disposed || version !== this.bootstrapVersion) return;
      const nextNames = nameSet(config.names);
      const nextUser = new Set(config.userNames.map(normalize).filter(Boolean));
      const nextPreserve = (config.preserve ?? []).map(normalize).filter(name => name.length >= 2).sort();
      if (nextPreserve.join('\n') !== this.preserve.join('\n')) { this.preserve = nextPreserve; this.localCache.clear(); if (this.active) this.stop(); }
      const changed = nextNames.size !== this.names.size || [...nextNames].some(name => !this.names.has(name))
        || nextUser.size !== this.serverUserNames.size || [...nextUser].some(name => !this.serverUserNames.has(name));
      if (changed) {
        if (this.active) this.stop();
        this.cache.clear(); this.retry.clear(); this.localCache.clear();
      }
      this.names = nextNames;
      this.serverUserNames = nextUser;
      this.rebuildUserNames();
      this.online = config.online;
      this.enabled = config.enabled;
      this.configured = true;
      this.reconcile();
    } catch { /* Keep the current language during a BB disconnection; retry next sync. */ }
  }
  /** Switch the interface language. 'en' restores every original string. */
  setLanguage(language: Language) {
    if (this.language === language) return;
    this.language = language;
    this.reconcile();
    this.publish();
  }
  /**
   * Names the window knows and the server does not: thread titles, people,
   * sections. They are never replaced, even when they equal a UI word.
   */
  setClientNames(names: Iterable<string>) {
    const next = new Set<string>();
    for (const name of names) { const n = normalize(name); if (n && n.length <= 300) next.add(n); }
    if (next.size === this.clientNames.size && [...next].every(n => this.clientNames.has(n))) return;
    this.clientNames = next;
    this.rebuildUserNames();
    this.localCache.clear();
    // Undo replacements that now hit a protected name.
    for (const [node, record] of this.textRecords) {
      if (this.userNames.has(record.key) && node.nodeValue === record.translated) { node.nodeValue = record.original; this.textRecords.delete(node); }
    }
    for (const [el, records] of this.attrRecords) for (const [attribute, record] of records) {
      if (this.userNames.has(record.key) && el.getAttribute(attribute) === record.translated) { el.setAttribute(attribute, record.original); records.delete(attribute); }
    }
    if (this.active) this.schedule(this.doc.body);
  }
  private rebuildUserNames() { this.userNames = new Set([...this.serverUserNames, ...this.clientNames]); }
  private reconcile() {
    const want = this.configured && this.enabled && this.language === 'ru' && !this.disposed;
    if (want && !this.active) this.start();
    else if (!want && this.active) this.stop();
    else if (this.active) this.schedule(this.doc.body);
  }
  private start() {
    this.active = true; this.revision++;
    const Mutation = this.doc.defaultView!.MutationObserver;
    this.observer = new Mutation(records => {
      for (const record of records) {
        if (record.type === 'childList') for (const node of record.addedNodes) this.roots.add(node);
        else this.roots.add(record.target);
      }
      this.schedule();
    });
    this.observer.observe(this.doc.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS, 'translate', 'data-bb-russian-skip', 'data-bb-russian-full-skip'] });
    this.schedule(this.doc.body);
  }
  private schedule(root?: Node) {
    if (!this.active || this.disposed) return;
    if (root) this.roots.add(root);
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.scan(); }, 60);
  }
  private read(target: Target) {
    if (target.inline) {
      const current = this.textNodes(target.node as Element);
      return current.length === target.inline.runs.length && target.inline.runs.every((run, i) => current[i] === run.node && run.node.nodeValue === run.expected) ? target.source : null;
    }
    return target.attribute ? (target.node as Element).getAttribute(target.attribute) : target.node.nodeValue;
  }
  private state(target: Target): RecordState | undefined { return target.attribute ? this.attrRecords.get(target.node as Element)?.get(target.attribute) : this.textRecords.get(target.node as Text); }
  private corePage(): boolean {
    const path = this.doc.defaultView!.location.pathname;
    return /^\/(?:settings|skills|plugins)(?:\/|$)/.test(path) && !/^\/plugins\/(?!russian-full(?:\/|$))/.test(path);
  }
  /** Decide how much of the pipeline an element may use. */
  zone(el: Element, attribute?: string): Zone {
    if (el.closest(SKIP)) return 'skip';
    // Field values never enter the pipeline; only their explanatory attributes do.
    if (attribute && el.matches('input,textarea,select,[role="textbox"],[contenteditable]')) {
      if (el.matches('input[type="password"],input[type="hidden"]') || !FIELD_ATTRS.has(attribute)) return 'skip';
      if (el.parentElement?.closest(HARD) || el.closest(MESSAGE)) return 'skip';
      return this.softZone(el);
    }
    if (el.closest(HARD)) return 'skip';
    if (el.closest(MESSAGE)) return attribute && el.matches(BUTTONISH) ? 'local' : 'skip';
    const named = el.closest(NAMES);
    if (named) {
      if (attribute) return named === el ? 'skip' : 'local';
      const button = el.closest(BUTTONISH);
      return button && button !== named && named.contains(button) ? 'local' : 'skip';
    }
    if (!attribute && el.closest('.font-mono')) return 'skip';
    return this.softZone(el);
  }
  private softZone(el: Element): Zone {
    // Tool rows in the timeline and plugin UIs can carry user data: no network.
    if (el.closest('[data-timeline-items]')) return 'local';
    if (el.closest('[data-bb-plugin]') && !this.corePage()) return 'local';
    return 'full';
  }
  /** Exact dictionary, "Label (⌘K)", "Label…"/"Label:" variants, then templates. */
  local(key: string, generic = true): string | null {
    const cacheKey = (generic ? '1' : '0') + key;
    if (this.localCache.has(cacheKey)) return this.localCache.get(cacheKey)!;
    let result: string | null = null;
    if (!this.userNames.has(key)) {
      if (Object.hasOwn(this.dictionary, key)) result = this.dictionary[key]!;
      if (result === null) {
        const shortcut = key.match(/^(.*?)\s+(\([^)]*[⌘⌥⇧⌃][^)]*\)|[⌘⌥⇧⌃][^\s]{0,8})$/u);
        const base = shortcut && Object.hasOwn(this.dictionary, shortcut[1]!) ? this.dictionary[shortcut[1]!] : null;
        if (base) result = `${base} ${shortcut![2]}`;
      }
      if (result === null) {
        const variant = key.match(/^(.+?)(…|\.\.\.|:|\?|!|\.)$/u);
        const base = variant && Object.hasOwn(this.dictionary, variant[1]!) ? this.dictionary[variant[1]!]! : null;
        if (base) result = base.replace(/[.…:?!]$/u, '') + (variant![2] === '...' ? '…' : variant![2]);
      }
      if (result === null && /[A-Za-z]{2}/.test(key)) result = translateTemplate(key, this.names, { userNames: this.userNames, generic });
      if (result !== null && !this.keepsPreserved(key, result)) result = null;
    }
    if (this.localCache.size > 20000) this.localCache.clear();
    this.localCache.set(cacheKey, result);
    return result;
  }
  /** Custom exceptions from the settings stay byte-identical even inside dictionary strings. */
  private keepsPreserved(key: string, result: string): boolean {
    for (const name of this.preserve) {
      if (!key.includes(name)) continue;
      const word = new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'u');
      if (word.test(key) && !result.includes(name)) return false;
    }
    return true;
  }
  private candidate(target: Target) {
    const el = target.attribute || target.inline ? target.node as Element : target.node.parentElement;
    if (!el) return;
    const zone = this.zone(el, target.attribute);
    if (zone === 'skip') return;
    if (!target.attribute && !target.inline) {
      const run = this.runOf(target.node as Text);
      if (run && this.runCandidate(run, zone === 'full')) return;
      const block = zone === 'full' ? el.closest(INLINE_BLOCK) : null;
      if (block && this.inlineCandidate(block)) return;
    }
    const current = this.read(target);
    if (!current || current.length > 5000) return;
    const old = this.state(target);
    if (old && current === old.translated) return;
    target.source = current; target.key = normalize(current);
    if (!target.key || this.userNames.has(target.key)) return;
    if (!target.inline) {
      const local = this.local(target.key, zone === 'full');
      if (local !== null) { this.apply(target, local); return; }
    }
    if (zone !== 'full' || this.names.has(target.key)) return;
    // Online fallback: long explanatory sentences only, as in bb-plugin-russian.
    if (!isProse(target.key, this.names) || target.key.split(' ').length < 3) return;
    // Tooltips and labels can repeat a thread or file name, toasts can quote server
    // errors: outside the settings pages they never go to the network.
    if (target.attribute && !this.corePage()) return;
    if (el.closest('[data-sonner-toast]')) return;
    if (!target.attribute && (el.closest('h1,h2,h3,h4,a') || (!el.closest('p,small,label,[role="tooltip"]') && el.closest('.font-medium,.font-semibold')))) return;
    if (!target.attribute && !this.corePage() && !el.closest(PROSE_STYLE)) return;
    const cached = this.cache.get(target.key);
    if (cached && preservesFragments(target.key, cached, this.names)) { this.apply(target, cached); return; }
    if (cached) this.cache.delete(target.key);
    if ((this.retry.get(target.key) ?? 0) > Date.now()) return;
    const pending = this.pending.get(target.key) ?? new Set<Target>();
    if (![...pending].some(t => t.node === target.node && t.attribute === target.attribute)) pending.add(target);
    this.pending.set(target.key, pending);
  }
  /** Adjacent text siblings, as React renders `{count} threads`. */
  private runOf(node: Text): Text[] | null {
    const isText = (n: Node | null): n is Text => !!n && n.nodeType === 3;
    if (!isText(node.previousSibling) && !isText(node.nextSibling)) return null;
    let first: Text = node;
    while (isText(first.previousSibling)) first = first.previousSibling;
    const run: Text[] = [];
    for (let n: Node | null = first; isText(n); n = n.nextSibling) run.push(n);
    return run.length > 1 ? run : null;
  }
  private runCandidate(run: Text[], generic: boolean): boolean {
    if (this.runSeen.has(run[0]!)) return true;
    const originals = run.map(node => {
      const current = node.nodeValue ?? '';
      const old = this.textRecords.get(node);
      return old && old.translated === current ? old.original : current;
    });
    const joined = originals.join('');
    const key = normalize(joined);
    if (!key || this.userNames.has(key) || !/[A-Za-z]{2}/.test(key)) return false;
    const translation = this.local(key, generic);
    if (translation === null) return false;
    for (const node of run) this.runSeen.add(node);
    const prefix = joined.match(/^\s*/u)![0], suffix = joined.match(/\s*$/u)![0];
    const text = prefix + translation + suffix;
    run.forEach((node, i) => {
      const value = i === 0 ? text : '';
      this.textRecords.set(node, { original: originals[i]!, translated: value, key });
      if (node.nodeValue !== value) node.nodeValue = value;
    });
    return true;
  }
  private textNodes(root: Element): Text[] {
    const nodes: Text[] = [];
    const walker = this.doc.createTreeWalker(root, 4);
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    return nodes;
  }
  private inlineCandidate(block: Element): boolean {
    if (this.inlineSeen.has(block)) return true;
    if (this.zone(block) !== 'full' || block.closest('h1,h2,h3,h4,a') || block.querySelector('p,div,button,input,textarea,select,iframe,svg,[contenteditable]')) return false;
    const nodes = this.textNodes(block);
    if (nodes.length < 2) return false;
    // Parts already translated from the dictionary stay with the per-node path.
    if (nodes.some(node => { const r = this.textRecords.get(node); return r && !r.key.includes('__BB_') && r.translated === node.nodeValue; })) return false;
    const runs = nodes.map(node => {
      const current = node.nodeValue ?? '';
      const old = this.textRecords.get(node);
      const original = old?.translated === current ? old.original : current;
      return { node, original, expected: current, fixed: this.zone(node.parentElement!) === 'skip' || this.names.has(normalize(original)) || this.userNames.has(normalize(original)) };
    });
    const prose = runs.filter(run => !run.fixed).map(run => run.original).join('');
    if (!isProse(prose, this.names) || normalize(prose).split(' ').length < 3) return false;
    // A whole sentence the dictionary knows is handled per node or as a run.
    if (this.local(normalize(runs.map(run => run.original).join(''))) !== null) return false;
    this.inlineSeen.add(block);
    if (runs.every(run => run.fixed || this.textRecords.get(run.node)?.translated === run.expected)) return true;
    const markers = runs.map((run, i) => `__BB_${run.fixed ? 'FIXED' : 'NODE'}_${letterId(i)}__`);
    markers.push(`__BB_NODE_${letterId(runs.length)}__`);
    const source = runs.map((run, i) => markers[i]! + (run.fixed ? '' : run.original)).join('') + markers.at(-1)!;
    if (source.length > 2400) return true;
    this.candidate({ node: block, source, key: normalize(source), inline: { runs, markers } });
    return true;
  }
  private scan() {
    if (!this.active || this.disposed) return;
    this.inlineSeen.clear(); this.runSeen.clear();
    const roots = [...this.roots]; this.roots.clear();
    for (const root of roots) {
      if (!root.isConnected) continue;
      if (root.nodeType === 3) this.candidate({ node: root as Text, source: '', key: '' });
      else if (root.nodeType === 1) {
        const element = root as Element;
        const walker = this.doc.createTreeWalker(element, 5, { acceptNode: node => {
          if (node.nodeType === 1 && (node as Element).matches(HARD)) { this.attributes(node as Element); return 2; }
          return 1;
        }});
        this.attributes(element);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (node.nodeType === 3) this.candidate({ node: node as Text, source: '', key: '' });
          else this.attributes(node as Element);
        }
      }
    }
    for (const node of this.textRecords.keys()) if (!node.isConnected) this.textRecords.delete(node);
    for (const node of this.attrRecords.keys()) if (!node.isConnected) this.attrRecords.delete(node);
    for (const [key, targets] of this.pending) {
      for (const target of targets) if (!target.node.isConnected) targets.delete(target);
      if (!targets.size) this.pending.delete(key);
    }
    this.publish(); void this.flush();
  }
  private attributes(el: Element) {
    for (const attribute of ATTRS) if (el.hasAttribute(attribute)) this.candidate({ node: el, attribute, source: '', key: '' });
  }
  private apply(target: Target, translation: string) {
    if (!target.node.isConnected || this.read(target) !== target.source || !this.active) return;
    const el = target.attribute || target.inline ? target.node as Element : target.node.parentElement;
    if (!el || this.zone(el, target.attribute) === 'skip') return;
    if (target.inline) {
      if (target.inline.runs.some(run => !run.fixed && this.zone(run.node.parentElement!) === 'skip')) return;
      const slots = decodeInline(translation, target.inline.markers);
      if (!slots || slots.length !== target.inline.runs.length) return;
      for (let i = 0; i < slots.length; i++) {
        const run = target.inline.runs[i]!;
        if (run.fixed) continue;
        const prefix = run.original.match(/^\s*/u)![0], suffix = run.original.match(/\s*$/u)![0];
        const translated = prefix + slots[i]!.trim() + suffix;
        this.textRecords.set(run.node, { original: run.original, translated, key: target.key });
        run.node.nodeValue = translated;
      }
      return;
    }
    const prefix = target.source.match(/^\s*/u)![0], suffix = target.source.match(/\s*$/u)![0];
    const translated = prefix + translation + suffix;
    if (translated === target.source) return;
    const record = { original: target.source, translated, key: target.key };
    if (target.attribute) {
      const el = target.node as Element;
      const records = this.attrRecords.get(el) ?? new Map<string, RecordState>();
      records.set(target.attribute, record); this.attrRecords.set(el, records);
      el.setAttribute(target.attribute, translated);
    } else { this.textRecords.set(target.node as Text, record); target.node.nodeValue = translated; }
  }
  private async flush() {
    if (this.flushing || !this.transport || !this.active || !this.online || !this.pending.size) return;
    this.flushing = true;
    const revision = this.revision;
    const batch = [...this.pending.keys()].slice(0, 16);
    const targets = new Map(batch.map(key => [key, this.pending.get(key)!]));
    for (const key of batch) this.pending.delete(key);
    try {
      const result = await this.transport.translate(batch);
      if (this.disposed || !this.active || revision !== this.revision) return;
      for (const key of batch) {
        const value = result.translations[key];
        if (value) {
          this.cache.set(key, value); this.retry.delete(key);
          for (const target of targets.get(key)!) this.apply(target, value);
        } else this.retry.set(key, Math.max(result.retryAt, Date.now() + 60000));
      }
    } catch { for (const key of batch) this.retry.set(key, Date.now() + 60000); }
    finally {
      this.flushing = false;
      if (this.active && !this.disposed) { this.publish(); this.schedule(); }
    }
  }
  private publish() {
    this.stats = { translated: this.textRecords.size + [...this.attrRecords.values()].reduce((n, attrs) => n + attrs.size, 0), pending: this.pending.size, missing: this.retry.size, active: this.active };
    for (const listener of this.listeners) listener();
    void this.transport?.report(this.stats).catch(() => {});
  }
  private stop() {
    this.active = false; this.revision++;
    this.observer?.disconnect(); this.observer = null;
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    this.roots.clear(); this.pending.clear();
    for (const [node, record] of this.textRecords) if (node.nodeValue === record.translated) node.nodeValue = record.original;
    for (const [el, records] of this.attrRecords) for (const [attribute, record] of records) if (el.getAttribute(attribute) === record.translated) el.setAttribute(attribute, record.original);
    this.textRecords.clear(); this.attrRecords.clear(); this.publish();
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.bootstrapVersion++; this.stop();
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null; this.transport = null; this.listeners.clear();
  }
}
