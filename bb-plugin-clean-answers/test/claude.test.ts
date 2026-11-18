import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runClaude } from "../lib/claude";

/** A stand-in for the claude CLI that prints the given stream-json lines. */
function fakeClaude(lines: unknown[], exitCode = 0): string {
  const dir = mkdtempSync(join(tmpdir(), "clean-answers-test-"));
  const bin = join(dir, "claude");
  const output = lines.map((line) => JSON.stringify(line)).join("\n");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(${JSON.stringify(output + "\n")});
  process.exit(${exitCode});
});
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const delta = (text: string) => ({
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: "text_delta", text } },
});

function run(bin: string, onText: (text: string) => void = () => {}, signal = new AbortController().signal) {
  return runClaude({ bin, model: "m", system: "s", prompt: "p", signal, onText });
}

describe("runClaude", () => {
  it("streams the text and resolves with the final result", async () => {
    const seen: string[] = [];
    const bin = fakeClaude([
      { type: "system", subtype: "init" },
      delta("Привет"),
      delta(", мир"),
      { type: "result", subtype: "success", is_error: false, result: "Привет, мир" },
    ]);
    await expect(run(bin, (text) => seen.push(text))).resolves.toBe("Привет, мир");
    expect(seen).toEqual(["Привет", "Привет, мир"]);
  });

  it("rejects with the CLI's error result", async () => {
    const bin = fakeClaude([{ type: "result", subtype: "success", is_error: true, result: "Not logged in" }], 1);
    await expect(run(bin)).rejects.toThrow("Not logged in");
  });

  it("rejects when cancelled before the start", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(run(fakeClaude([]), () => {}, controller.signal)).rejects.toThrow("cancelled");
  });
});
