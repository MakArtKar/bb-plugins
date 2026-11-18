// Runs one rewrite through the Claude Code CLI (`claude -p`) on the bb server.
// The CLI uses the server user's Claude login, so no API key is needed. Tools,
// MCP servers, settings, and session files are all off: the model only sees
// the system prompt and the message.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const TIMEOUT_MS = 180_000;

/** The configured path, else `claude` on PATH or in its usual install dirs. */
export function resolveClaude(configured: string): string | null {
  const candidates = configured.trim()
    ? [configured.trim()]
    : [
        ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "claude")),
        join(homedir(), ".local", "bin", "claude"),
        join(homedir(), ".claude", "local", "claude"),
      ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try the next one
    }
  }
  return null;
}

/** An empty working directory, so the CLI finds no CLAUDE.md to load. */
function workDir(): string {
  const dir = join(tmpdir(), "bb-clean-answers");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface RewriteRun {
  bin: string;
  model: string;
  system: string;
  prompt: string;
  signal: AbortSignal;
  /** Called with the whole text so far after each streamed chunk. */
  onText: (text: string) => void;
}

/** Streams the model's answer and resolves with the final text. */
export function runClaude(run: RewriteRun): Promise<string> {
  return new Promise((resolve, reject) => {
    if (run.signal.aborted) {
      reject(new Error("cancelled"));
      return;
    }
    const child = spawn(
      run.bin,
      [
        "-p",
        "--model", run.model,
        "--system-prompt", run.system,
        "--tools", "",
        "--strict-mcp-config",
        "--setting-sources", "",
        "--no-session-persistence",
        "--output-format", "stream-json",
        "--include-partial-messages",
        "--verbose",
      ],
      { cwd: workDir(), stdio: ["pipe", "pipe", "pipe"] },
    );

    let text = "";
    let result: string | null = null;
    let failure: string | null = null;
    let stderr = "";
    let buffer = "";

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, TIMEOUT_MS);
    const abort = () => child.kill("SIGTERM");
    run.signal.addEventListener("abort", abort, { once: true });

    function handleLine(line: string) {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      const record = event as Record<string, unknown>;
      if (record.type === "stream_event") {
        const inner = record.event as { type?: string; delta?: { type?: string; text?: string } } | undefined;
        if (inner?.type === "content_block_delta" && inner.delta?.type === "text_delta" && inner.delta.text) {
          text += inner.delta.text;
          run.onText(text);
        }
      } else if (record.type === "result") {
        if (record.is_error === true || record.subtype !== "success") {
          failure = typeof record.result === "string" && record.result ? record.result : String(record.subtype);
        } else if (typeof record.result === "string") {
          result = record.result;
        }
      }
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2_000);
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      run.signal.removeEventListener("abort", abort);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      run.signal.removeEventListener("abort", abort);
      if (buffer.trim()) handleLine(buffer);
      if (run.signal.aborted) reject(new Error("cancelled"));
      else if (timedOut) reject(new Error(`no answer from claude in ${TIMEOUT_MS / 1000} s`));
      else if (failure !== null) reject(new Error(failure));
      else if (code !== 0) reject(new Error(stderr.trim() || `claude exited with code ${code}`));
      else resolve(result ?? text);
    });

    child.stdin.end(run.prompt);
  });
}
