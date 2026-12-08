// Which language the tour speaks.
//
// 1. The person's own choice inside the tour (the RU/EN switch in the bubble).
// 2. The choice of a language plugin such as "Русский (весь интерфейс)", read
//    from a DOM attribute or a localStorage key it may expose.
// 3. Whether the bb interface on screen is already in Russian: a translation
//    plugin rewrites the sidebar labels, so Cyrillic there means Russian.
// 4. Russian, unless the browser's preferred language is English.
import type { Lang } from "./steps";

export const LANGUAGE_OVERRIDE_KEY = "bb-onboarding-tour:lang";

/** Attributes on <html> a language plugin may set to "ru" or "en". */
export const LANGUAGE_ATTRIBUTES = ["data-bb-ui-lang", "data-bb-russian-lang", "data-bb-lang"] as const;

/** localStorage keys a language plugin may write; values "ru"/"en" or JSON with `lang`. */
export const LANGUAGE_STORAGE_KEYS = ["bb-ui-lang", "bb-russian-full:lang", "bb-plugin-russian-full:lang", "bb-russian:lang"] as const;

/** Places that hold bb's own interface words (not names people typed). */
const INTERFACE_LABELS = [
  "[data-sidebar-header-slot] button",
  '[data-footer-item^="builtin:"] [data-sidebar="menu-button"]',
  "[data-new-thread-footer] button",
];

export interface LanguageEnv {
  doc: Document | null;
  storage: Pick<Storage, "getItem"> | null;
  languages: readonly string[];
}

export function parseLang(value: unknown): Lang | null {
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (text.startsWith("{") || text.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") text = parsed;
      else if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        return parseLang(record.lang ?? record.language ?? record.locale);
      } else return null;
    } catch {
      return null;
    }
  }
  const lower = text.toLowerCase();
  if (lower === "ru" || lower.startsWith("ru-")) return "ru";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return null;
}

function read(storage: LanguageEnv["storage"], key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** The language a language plugin chose, if it left a trace. */
export function companionLanguage(env: LanguageEnv): Lang | null {
  const root = env.doc?.documentElement;
  if (root) {
    for (const attribute of LANGUAGE_ATTRIBUTES) {
      const lang = parseLang(root.getAttribute(attribute));
      if (lang) return lang;
    }
  }
  for (const key of LANGUAGE_STORAGE_KEYS) {
    const lang = parseLang(read(env.storage, key));
    if (lang) return lang;
  }
  return null;
}

const CYRILLIC = /[А-Яа-яЁё]/;
const LATIN = /[A-Za-z]/;

/** "ru" when bb's own labels on screen are in Russian, "en" when in English, else null. */
export function interfaceLanguage(doc: Document | null): Lang | null {
  if (!doc) return null;
  let latin = 0;
  for (const selector of INTERFACE_LABELS) {
    for (const element of doc.querySelectorAll(selector)) {
      const text = `${(element as HTMLElement).innerText ?? element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""}`;
      if (CYRILLIC.test(text)) return "ru";
      if (LATIN.test(text)) latin += 1;
    }
  }
  // English labels only say something when a translation plugin is present.
  const translator = doc.querySelector('[data-footer-item*="russian"], [data-bb-plugin*="russian"]');
  return latin > 0 && translator ? "en" : null;
}

/** English only when the browser's first preferred language is English. */
export function browserLanguage(languages: readonly string[]): Lang {
  const first = (languages[0] ?? "").toLowerCase();
  return first === "en" || first.startsWith("en-") || first.startsWith("en_") ? "en" : "ru";
}

export function detectLanguage(env: LanguageEnv): Lang {
  return (
    parseLang(read(env.storage, LANGUAGE_OVERRIDE_KEY)) ??
    companionLanguage(env) ??
    interfaceLanguage(env.doc) ??
    browserLanguage(env.languages)
  );
}

export function browserEnv(): LanguageEnv {
  const hasWindow = typeof window !== "undefined";
  let storage: Storage | null = null;
  try {
    storage = hasWindow ? window.localStorage : null;
  } catch {
    storage = null;
  }
  return {
    doc: typeof document === "undefined" ? null : document,
    storage,
    languages: typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language ?? ""],
  };
}

export function saveLanguageOverride(lang: Lang): void {
  try {
    window.localStorage.setItem(LANGUAGE_OVERRIDE_KEY, lang);
  } catch {
    // Private mode or storage disabled: the choice lasts for this tour only.
  }
}
