import type { Language } from './dom';

/**
 * The interface language of this window. Starts from this browser's last
 * choice (default RU); the Bridge then loads the choice saved for the current
 * person, when bb exposes one.
 */
export type LanguageSource = 'user' | 'server' | 'local';
const STORAGE_KEY = 'bb-plugin-russian-full:language';
export const DEFAULT_LANGUAGE: Language = 'ru';

function readLocal(): Language | null {
  try {
    const value = globalThis.localStorage?.getItem(STORAGE_KEY);
    return value === 'ru' || value === 'en' ? value : null;
  } catch { return null; }
}
const SHARED_STORAGE_KEY = 'bb-ui-lang';

function publish(language: Language) {
  try { globalThis.document?.documentElement?.setAttribute('data-bb-ui-lang', language); } catch { /* no document in tests */ }
}

function writeLocal(language: Language) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, language);
    globalThis.localStorage?.setItem(SHARED_STORAGE_KEY, language);
  } catch { /* private mode: memory only */ }
  publish(language);
}

let current: Language = readLocal() ?? DEFAULT_LANGUAGE;
publish(current);
const listeners = new Set<(source: LanguageSource) => void>();

export const languageStore = {
  get: (): Language => current,
  subscribe(listener: (source: LanguageSource) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  set(language: Language, source: LanguageSource) {
    if (language !== 'ru' && language !== 'en') return;
    writeLocal(language);
    if (language === current) return;
    current = language;
    for (const listener of [...listeners]) listener(source);
  },
  toggle() { this.set(current === 'ru' ? 'en' : 'ru', 'user'); },
};
