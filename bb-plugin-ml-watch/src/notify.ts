// Telegram notifications through the shared send-telegram helper
// ($AGENTS_HOME/clis/send-telegram), in the telegram-notification skill format.
import { homedir } from "node:os";
import { join } from "node:path";
import type { Run } from "./model";
import { wandbUrl } from "./model";
import { run } from "./ssh";

export function helperPath(configured: string): string {
  if (configured.trim() !== "") return configured.trim().replace(/^~/, homedir());
  const agents = process.env.AGENTS_HOME ?? join(homedir(), ".agents");
  return join(agents, "clis", "send-telegram", "send_telegram", "cli.py");
}

export function crashMessage(r: Run): string {
  const where = [r.host && r.host !== "local" ? r.host : null, r.jobId ? `job ${r.jobId}` : null, r.observed.wandb?.host ?? null]
    .filter(Boolean)
    .join(" · ");
  return [
    `🚫 ML run crashed: ${r.name}`,
    "",
    `Reason: ${r.statusReason ?? "unknown"}`,
    where ? `Where: ${where}` : null,
    r.wandb ? `wandb: ${wandbUrl(r.wandb)}` : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export function finishMessage(r: Run): string {
  return [`✅ ML run finished: ${r.name}`, "", r.statusReason ?? "", r.wandb ? `wandb: ${wandbUrl(r.wandb)}` : ""]
    .filter((line, i) => i < 2 || line !== "")
    .join("\n")
    .trim();
}

/** Send once. Returns the helper's answer ("Notification sent", "... skipping ...") or the error. */
export async function sendTelegram(helper: string, message: string): Promise<string> {
  const result = await run("python3", [helper, "send", "--message", message], "", 30_000);
  const text = (result.stdout.trim() || result.stderr.trim() || `exit ${result.code}`).split("\n").pop()!;
  return result.code === 0 ? text : `failed: ${text}`;
}
