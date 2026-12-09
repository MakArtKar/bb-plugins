// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { browserLanguage, detectLanguage, LANGUAGE_OVERRIDE_KEY, parseLang } from "../lib/language";

function storage(values: Record<string, string>) {
  return { getItem: (key: string) => values[key] ?? null };
}

afterEach(() => {
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-bb-ui-lang");
});

describe("detectLanguage", () => {
  it("defaults to Russian", () => {
    expect(detectLanguage({ doc: document, storage: storage({}), languages: ["de-DE"] })).toBe("ru");
  });

  it("uses English only when the browser's first language is English", () => {
    expect(detectLanguage({ doc: document, storage: storage({}), languages: ["en-US", "ru"] })).toBe("en");
    expect(detectLanguage({ doc: document, storage: storage({}), languages: ["ru-RU", "en-US"] })).toBe("ru");
  });

  it("follows the language plugin's attribute on <html>", () => {
    document.documentElement.setAttribute("data-bb-ui-lang", "en");
    expect(detectLanguage({ doc: document, storage: storage({}), languages: ["ru"] })).toBe("en");
  });

  it("follows the language plugin's localStorage choice, plain or JSON", () => {
    expect(detectLanguage({ doc: document, storage: storage({ "bb-ui-lang": "en" }), languages: ["ru"] })).toBe("en");
    expect(detectLanguage({ doc: document, storage: storage({ "bb-russian-full:lang": '{"lang":"ru"}' }), languages: ["en"] })).toBe("ru");
  });

  it("reads a Russian interface on screen as a Russian choice", () => {
    document.body.innerHTML = `<div data-sidebar-header-slot><button>Новый тред</button></div>`;
    expect(detectLanguage({ doc: document, storage: storage({}), languages: ["en-US"] })).toBe("ru");
  });

  it("reads English labels as English only when a translation plugin is present", () => {
    document.body.innerHTML = `<div data-sidebar-header-slot><button>New thread</button></div>`;
    expect(detectLanguage({ doc: document, storage: storage({}), languages: ["ru"] })).toBe("ru");
    document.body.innerHTML += `<li data-footer-item="plugin:russian-full/lang"></li>`;
    expect(detectLanguage({ doc: document, storage: storage({}), languages: ["ru"] })).toBe("en");
  });

  it("the switch inside the tour wins over everything", () => {
    document.documentElement.setAttribute("data-bb-ui-lang", "ru");
    expect(detectLanguage({ doc: document, storage: storage({ [LANGUAGE_OVERRIDE_KEY]: "en" }), languages: ["ru"] })).toBe("en");
  });

  it("survives storage that throws", () => {
    const broken = { getItem: () => { throw new Error("denied"); } };
    expect(detectLanguage({ doc: null, storage: broken, languages: [] })).toBe("ru");
  });
});

describe("parseLang", () => {
  it("accepts ru/en codes and rejects others", () => {
    expect(parseLang("ru-RU")).toBe("ru");
    expect(parseLang('"en"')).toBe("en");
    expect(parseLang("de")).toBeNull();
    expect(parseLang("{bad json")).toBeNull();
    expect(browserLanguage([])).toBe("ru");
  });
});
