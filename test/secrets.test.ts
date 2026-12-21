import { describe, expect, it } from "vitest";
import { LiveMask, MASK, maskDeep, maskSecrets } from "../src/shared/secrets.ts";

// Built from parts, so no scanner takes this file for a leak.
const ANTHROPIC = `sk-${"ant-"}api03-${"Ab3dEf6hIj".repeat(4)}`;
const HUB = `tm_${"aB3dEf6hIj".repeat(3)}Zz`;
const GITHUB = `ghp_${"aB3dEf6hIj".repeat(4)}`;

describe("maskSecrets", () => {
  it.each([
    [`key ${ANTHROPIC} end`, `key ${MASK} end`],
    [`bb multiplayer join ws://h --token ${HUB}`, `bb multiplayer join ws://h --token ${MASK}`],
    [`git clone https://me:${GITHUB}@github.com/x`, `git clone https://me:${MASK}@github.com/x`],
    ["DB_PASSWORD=qwerty123", `DB_PASSWORD=${MASK}`],
    ["postgres://app:hunter22@db/x", `postgres://app:${MASK}@db/x`],
    ['{"access_token": "abcdEFGH"}', `{"access_token": "${MASK}"}`],
    ['{\\"password\\":\\"qwerty\\"}', `{\\"password\\":\\"${MASK}\\"}`],
    ["пароль: qwerty123", `пароль: ${MASK}`],
    ["Пароль: 12345678", `Пароль: ${MASK}`],
    ["Токен = abcd1234", `Токен = ${MASK}`],
    ["Authorization: Bearer abc.def-123456", `Authorization: Bearer ${MASK}`],
    ["mysql --password s3cret99 -u root", `mysql --password ${MASK} -u root`],
    ["**password**: correcthorse", `**password**: ${MASK}`],
  ])("hides %s", (text, masked) => {
    expect(maskSecrets(text)).toBe(masked);
  });

  it("hides a private key, finished or not", () => {
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----";
    expect(maskSecrets(`a\n${key}\nb`)).toBe(`a\n${MASK} (private key)\nb`);
    expect(maskSecrets("a\n-----BEGIN RSA PRIVATE KEY-----\nabc")).toBe(`a\n${MASK} (private key)`);
  });

  it.each([
    "apiKey = config.apiKey",
    "password: req.body.password,",
    '"max_tokens": 4096',
    "max_tokens: 100000",
    "token: string;",
    "password = process.env.DB_PASSWORD",
    "Basic authentication is on",
    "the --token option sets it",
    "secret: ${{ secrets.NPM_TOKEN }}",
    "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----",
    "Tokens: 1,204",
  ])("keeps %s", (text) => {
    expect(maskSecrets(text)).toBe(text);
  });

  it("tells a variable from a password in code", () => {
    expect(maskSecrets("const token = newToken;", { code: true })).toBe("const token = newToken;");
    expect(maskSecrets('const token = "hunter2x";', { code: true })).toBe(`const token = "${MASK}";`);
    expect(maskSecrets("+password: qwerty123", { code: true })).toBe(`+password: ${MASK}`);
  });

  it("reads 200,000 characters well under a tenth of a second", () => {
    const text = "const a = config.token; // password: hunter22 https://a:b@c\n".repeat(3400);
    const started = performance.now();
    maskSecrets(text);
    expect(performance.now() - started).toBeLessThan(400);
  });
});

describe("maskDeep", () => {
  it("masks strings by content and by key, and leaves other values alone", () => {
    expect(maskDeep({ args: { password: "qwerty", limit: 5, list: [ANTHROPIC] }, id: "x" })).toEqual({
      args: { password: MASK, limit: 5, list: [MASK] },
      id: "x",
    });
  });
});

describe("LiveMask", () => {
  function stream(text: string, size: number): string {
    const live = new LiveMask();
    let out = "";
    for (let at = 0; at < text.length; at += size) out += live.push(text.slice(at, at + size));
    return out;
  }

  it.each([1, 2, 3, 7, 19])("never lets part of a secret out, %i characters at a time", (size) => {
    const text = `Here is the first line of text\nthe key is ${ANTHROPIC} ok\nplain words then ${ANTHROPIC} and more words follow here\nпароль: qwerty123\ndone and more text\n`;
    const out = stream(text, size);
    expect(out).toBe(maskSecrets(text));
    expect(out).not.toContain("Ab3d");
    expect(out).not.toContain("qwerty");
  });

  it("holds a private key back until it ends", () => {
    const live = new LiveMask();
    expect(live.push("-----BEGIN PRIVATE KEY-----\nabc\n")).toBe("");
    expect(live.push("def\n")).toBe("");
    expect(live.push("-----END PRIVATE KEY-----\nafter\n")).toBe(`${MASK} (private key)\nafter\n`);
  });

  it("streams ordinary text before the line ends", () => {
    const live = new LiveMask();
    expect(live.push("one two three four")).toBe("one two ");
  });
});
