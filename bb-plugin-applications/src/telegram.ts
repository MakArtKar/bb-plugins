// Telegram on the bb server:
// - the user's own account through the tg-client daemon (~/services/tg-client):
//   chat history and drafts, never sending;
// - notifications to the user through the shared send-telegram helper
//   ($AGENTS_HOME/clis/send-telegram), as bb-plugin-ml-watch does.
import { execFile } from "node:child_process";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

export function daemonSocket(configured: string): string {
  if (configured.trim()) return configured.trim().replace(/^~/, homedir());
  return join(homedir(), "services", "tg-client", "run", "tgd.sock");
}

export function helperPath(configured: string): string {
  if (configured.trim()) return configured.trim().replace(/^~/, homedir());
  const agents = process.env.AGENTS_HOME ?? join(homedir(), ".agents");
  return join(agents, "clis", "send-telegram", "send_telegram", "cli.py");
}

/** One operation of the tg-client daemon. */
export function tgCall<T>(socket: string, op: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(params);
    const request = http.request(
      {
        socketPath: socket,
        path: `/op/${op}`,
        method: "POST",
        headers: { "content-type": "application/json", "x-caller": "bb-plugin-applications", "content-length": Buffer.byteLength(body) },
        timeout: timeoutMs,
      },
      (response) => {
        let data = "";
        response.on("data", (chunk) => (data += chunk));
        response.on("end", () => {
          try {
            const parsed = JSON.parse(data) as { ok: boolean; result?: T; error?: string };
            if (parsed.ok) resolve(parsed.result as T);
            else reject(new Error(parsed.error ?? "telegram daemon error"));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("telegram daemon timed out")));
    request.on("error", (error: NodeJS.ErrnoException) => reject(new Error(`telegram daemon unavailable (${error.code ?? error.message})`)));
    request.end(body);
  });
}

export interface TgMessage {
  id: number;
  date: string;
  from: string;
  text: string;
}

export interface TgHistory {
  chat_id: number;
  chat: string;
  type: string;
  messages: TgMessage[];
}

export interface TgChat {
  id: number;
  title: string;
  type: string;
  last_date: string | null;
}

/**
 * Messages of a private chat written by the other person after `since`.
 * In a private chat the chat title is the other person's name, and the
 * daemon names the sender of each message the same way.
 */
export function repliesSince(history: TgHistory, since: string): TgMessage[] {
  const after = Date.parse(since);
  return history.messages.filter((message) => message.from === history.chat && Date.parse(message.date) > after);
}

/** Runs the send-telegram helper once. Returns its last line, or "failed: …". */
export function sendTelegram(helper: string, message: string): Promise<string> {
  return new Promise((resolve) => {
    execFile("python3", [helper, "send", "--message", message], { timeout: 30_000 }, (error, stdout, stderr) => {
      const text = (stdout.trim() || stderr.trim() || (error ? error.message : "")).split("\n").pop() ?? "";
      resolve(error ? `failed: ${text}` : text || "sent");
    });
  });
}
