// The one-file hub that `npx github:…` runs on a server.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseInviteCode } from "../hub/protocol.ts";

describe("bin/multiplayer-hub.mjs", () => {
  it("is built from the current hub code (npm run build:hub)", () => {
    const fresh = join(mkdtempSync(join(tmpdir(), "hub-bundle-")), "hub.mjs");
    execFileSync(process.execPath, ["scripts/build-hub.mjs", fresh]);
    expect(readFileSync("bin/multiplayer-hub.mjs", "utf8") === readFileSync(fresh, "utf8")).toBe(true);
  });

  it("runs with plain Node and makes a team with its owner code", () => {
    const data = mkdtempSync(join(tmpdir(), "hub-data-"));
    const output = execFileSync(process.execPath, ["bin/multiplayer-hub.mjs", "create-team", "Ops", "--json", "--data", data, "--url", "wss://hub.example.test"], { encoding: "utf8" });
    const made = JSON.parse(output) as { team: { name: string }; code: string };
    expect(made.team.name).toBe("Ops");
    expect(parseInviteCode(made.code)).toMatchObject({ hubUrl: "wss://hub.example.test", teamName: "Ops" });
  });
});
