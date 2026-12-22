// Hides secrets in everything that leaves this bb for a teammate.
//
// Best effort: known token shapes, private keys, credentials in URLs, and
// values given to names such as `password` or `API_KEY`. A secret with no
// recognisable shape and no telling name still shows.
//
// Derived from maskSecrets in bb-plugin-guest-view, Copyright (c) 2026 nfour,
// MIT License. The license text is in THIRD_PARTY_NOTICES.md.

export const MASK = "[hidden]";

/** Tokens with a recognisable shape, matched anywhere in the text. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /\btm_[A-Za-z0-9_-]{20,}/g, // this plugin's own hub tokens
  /\bsk-(?:ant-|proj-|live-|or-)?[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic, OpenRouter
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bAIza[0-9A-Za-z_-]{35}/g, // Google
  /\bya29\.[0-9A-Za-z_-]{20,}/g, // Google OAuth
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /\by[0-3]_[A-Za-z0-9_-]{30,}/g, // Yandex OAuth
  /\bAQVN[A-Za-z0-9_-]{30,}/g, // Yandex Cloud
  /\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b/g, // Telegram bots
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/g;

const PASSWORD_WORDS = new Set([
  "password", "passwords", "passwd", "pwd", "passphrase", "passcode",
  "пароль", "пароли", "пароля",
]);
/** Words that say the value beside a name is a secret (names are split at `_`, `-`, `.` and capitals first). */
const SECRET_WORDS = new Set([
  ...PASSWORD_WORDS,
  "secret", "secrets", "token", "tokens", "credential", "credentials", "auth", "oauth", "authorization",
  "apikey", "privatekey", "accesskey", "secretkey",
  "токен", "токены", "токена", "секрет", "секреты",
]);
/** `<partner> key` also names a secret ("api_key", "privateKey"). */
const KEY_PARTNERS = new Set(["api", "private", "access", "secret", "signing", "encryption", "master"]);
/** Values that are placeholders or types, not secrets. */
const PLAIN_VALUE =
  /^(?:string|number|boolean|null|undefined|true|false|none|nil|required|optional|empty|unset|redacted|masked|hidden|bearer|basic|token|digest|\$\{?[A-Za-z_][\w.]*\}?|\$\(.*|\$\{\{.*|<[^>]*>|x{4,}|\*{3,}|\.{3,}|…)\.?$/iu;
/** `config.apiKey`, `process.env.TOKEN`, `opts["token"]`: code that names a secret without holding it. */
const MEMBER_ACCESS = /^!?[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[[^\]]*\]?)+!?$/u;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z_$]*$/u;

function nameWords(name: string): string[] {
  return name
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

function looksSecret(words: readonly string[]): boolean {
  return words.some((word, i) => SECRET_WORDS.has(word) || (word === "key" && i > 0 && KEY_PARTNERS.has(words[i - 1]!)));
}

/** Long, with letters and digits mixed: a generated value rather than a word. */
function looksGenerated(value: string): boolean {
  return value.length >= 16 && /\d/u.test(value) && /[A-Za-z]/u.test(value) && /^[A-Za-z0-9+/=_-]+$/u.test(value);
}

export interface MaskOptions {
  /** Source code, diffs and command output: a bare word after `password:` is a variable, not a password. */
  code?: boolean;
}

function isSecretValue(value: string, quoted: boolean, words: readonly string[], code: boolean): boolean {
  if (value.length < 4 || value.startsWith(MASK) || PLAIN_VALUE.test(value)) return false;
  if (/^[\d.,:_-]+$/u.test(value)) return words.some((word) => PASSWORD_WORDS.has(word));
  if (quoted) return true;
  if (value.includes("(") || MEMBER_ACCESS.test(value)) return false;
  return !(code && IDENTIFIER.test(value));
}

/** A name, then `=`, `:`, `:=` or `=>`. Quotes may be escaped, as in JSON inside a string. */
const NAME_AND_SEPARATOR = /(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_.-]{1,80})([*_`"'\\]{0,3}[ \t]{0,4}(?:=>|:=|[=:])[ \t]{0,4})/gu;
const SCHEME = /^(?:Bearer|Basic|Token|Digest)[ \t]+/iu;
const BARE_VALUE = /(?:(?:Bearer|Basic|Token|Digest)[ \t]+)?(?:[^\s"'`,;)\\]|,(?=\S))+/iuy;

/** The value that starts at `from`: where it begins, where it ends, whether it is quoted. */
function readValue(text: string, from: number): { start: number; end: number; quoted: boolean } | null {
  let at = from;
  while (text[at] === "\\") at += 1;
  const quote = text[at];
  if (quote === '"' || quote === "'" || quote === "`") {
    const start = at + 1;
    let end = start;
    while (end < text.length && text[end] !== quote && text[end] !== "\n") end += 1;
    if (text[end] !== quote) return null;
    if (at > from) while (end > start && text[end - 1] === "\\") end -= 1;
    return { start, end, quoted: true };
  }
  BARE_VALUE.lastIndex = from;
  const bare = BARE_VALUE.exec(text);
  return bare === null ? null : { start: from, end: from + bare[0].length, quoted: false };
}

function maskNamedValues(text: string, code: boolean): string {
  let result = "";
  let copied = 0;
  NAME_AND_SEPARATOR.lastIndex = 0;
  for (let found = NAME_AND_SEPARATOR.exec(text); found; found = NAME_AND_SEPARATOR.exec(text)) {
    const words = nameWords(found[1]!);
    if (!looksSecret(words)) continue;
    const value = readValue(text, NAME_AND_SEPARATOR.lastIndex);
    if (value === null) continue;
    const raw = text.slice(value.start, value.end);
    const scheme = SCHEME.exec(raw)?.[0] ?? "";
    if (!isSecretValue(raw.slice(scheme.length), value.quoted, words, code)) continue;
    result += text.slice(copied, value.start) + scheme + MASK;
    copied = value.end;
    NAME_AND_SEPARATOR.lastIndex = value.end;
  }
  return result + text.slice(copied);
}

export function maskSecrets(text: string, options: MaskOptions = {}): string {
  if (text.length < 4) return text;
  let out = text.replace(PRIVATE_KEY, `${MASK} (private key)`);
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, MASK);
  // A scheme word followed by something that looks like a credential: it has a digit or a symbol, so "Basic authentication" stays.
  out = out.replace(/\b(Bearer|Basic|Token)\s+(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{12,}/g, `$1 ${MASK}`);
  out = out.replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]*):([^\s@/]+)@/giu, `$1$2:${MASK}@`);
  // `--token abc123…` on a command line.
  out = out.replace(/(--([a-z][a-z0-9-]*)[ \t]+)([^\s"'`-][^\s"'`]*)/giu, (whole, lead: string, name: string, value: string) =>
    looksSecret(nameWords(name)) && (looksGenerated(value) || (value.length >= 4 && /\d/u.test(value) && /[^\d]/u.test(value)))
      ? `${lead}${MASK}`
      : whole,
  );
  return maskNamedValues(out, options.code === true);
}

/** Longest string kept in a shared record; a longer one is cut. */
export const MAX_FIELD_CHARS = 200_000;

function maskString(text: string, options: MaskOptions): string {
  const masked = maskSecrets(text, options);
  return masked.length <= MAX_FIELD_CHARS ? masked : `${masked.slice(0, MAX_FIELD_CHARS)}\n…[cut]`;
}

/** Masks every string in a JSON value, and string values whose key names a secret. */
export function maskDeep(value: unknown, options: MaskOptions = {}, depth = 0): unknown {
  if (typeof value === "string") return maskString(value, options);
  if (value === null || typeof value !== "object") return value;
  if (depth > 64) return null;
  if (Array.isArray(value)) return value.map((entry) => maskDeep(entry, options, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const words = typeof entry === "string" ? nameWords(key) : [];
    out[key] =
      typeof entry === "string" && looksSecret(words) && isSecretValue(entry, true, words, false)
        ? MASK
        : maskDeep(entry, options, depth + 1);
  }
  return out;
}

/** A line that names a secret, holds a URL or starts a key: sent only once it is complete. */
const RISKY_LINE = /secret|token|passw|pwd|passphrase|credential|auth|key|bearer|basic|:\/\/|-----|парол|токен|секрет/iu;
const OPEN_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?![\s\S]*-----END )/u;

/**
 * Masks text that arrives in pieces. A secret cut in two between pieces has no
 * recognisable shape in either, so the end of the text is held back: the last
 * two words of an ordinary line, and the whole of a line that looks risky.
 * The finished text is masked again as a whole when its record completes.
 */
export class LiveMask {
  private pending = "";
  private sent = "";
  private readonly options: MaskOptions;

  constructor(options: MaskOptions = {}) {
    this.options = options;
  }

  /** Text that is safe to send now ("" when everything is held back). */
  push(piece: string): string {
    this.pending += piece;
    if (OPEN_PRIVATE_KEY.test(this.pending)) return "";
    let out = "";
    const lineEnd = this.pending.lastIndexOf("\n") + 1;
    if (lineEnd > 0) {
      out = this.rest(maskSecrets(this.pending.slice(0, lineEnd), this.options));
      this.sent = "";
      this.pending = this.pending.slice(lineEnd);
    }
    if (this.pending === "" || RISKY_LINE.test(this.pending)) return out;
    const safe = /^[\s\S]*\s(?=\S+\s+\S*$)/u.exec(this.pending)?.[0] ?? "";
    const masked = maskSecrets(safe, this.options);
    if (masked.length > this.sent.length && masked.startsWith(this.sent)) {
      out += masked.slice(this.sent.length);
      this.sent = masked;
    }
    return out;
  }

  private rest(masked: string): string {
    if (masked.startsWith(this.sent)) return masked.slice(this.sent.length);
    let same = 0;
    while (same < this.sent.length && masked[same] === this.sent[same]) same += 1;
    return masked.slice(same);
  }
}
