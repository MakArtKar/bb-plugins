// Parsers for what the node board needs from a compute node's output, next to
// the GPU rows, mounts and process trees that server.ts already reads.
import type { GpuApp } from "../server";

/**
 * GPU query on a compute node. stderr joins stdout between two marker lines,
 * so nvidia-smi's own error text (a GPU that fell off the bus, a driver that
 * does not answer) reaches the plugin and nothing a login script prints is
 * taken for it. The last line carries the exit code. nvidia-smi gets
 * `seconds` on the node itself: it hangs on a broken GPU, and a limit measured
 * there does not mistake a slow login for that.
 */
export const nodeQuery = (seconds = 20) =>
  `echo SMIBEGIN; timeout -k 2 ${seconds} nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>&1; printf 'SMI\\t%s\\n' "$?"`;
export const NODE_QUERY = nodeQuery();

/** Values nvidia-smi prints in a GPU row instead of a number when the GPU is broken. */
const BROKEN_VALUE = /error|err!|lost/i;
/** Exit codes of `timeout` when it had to stop the command (TERM, then KILL). */
const TIMED_OUT = ["124", "137"];

/**
 * Whether nvidia-smi ran on the node, and its error text: lines that are not
 * GPU rows, GPU rows with error values, a non-zero exit code, or no answer
 * within its time limit. Without both markers it did not run (the ssh hop
 * failed or was cut), which says nothing about the GPUs.
 */
export function parseSmi(stdout: string): { ran: boolean; error: string | null } {
  const lines = stdout.split("\n");
  const begin = lines.indexOf("SMIBEGIN");
  const end = lines.findIndex((line, index) => index > begin && line.startsWith("SMI\t"));
  if (begin === -1 || end === -1) return { ran: false, error: null };
  const problems: string[] = [];
  for (const line of lines.slice(begin + 1, end)) {
    const text = line.trim();
    if (text === "") continue;
    const fields = text.split(",").map((part) => part.trim());
    if (fields.length < 5 || !/^\d+$/.test(fields[0]!)) problems.push(text);
    else if (fields.slice(2).some((value) => BROKEN_VALUE.test(value))) {
      problems.push(`GPU ${fields[0]}: ${fields.slice(2).filter((value) => BROKEN_VALUE.test(value)).join(", ")}`);
    }
  }
  const code = lines[end]!.split("\t")[1] ?? "";
  if (TIMED_OUT.includes(code)) problems.push("no answer within its time limit (nvidia-smi hangs)");
  else if (problems.length === 0 && code !== "0") problems.push(`exit code ${code || "?"}`);
  return { ran: true, error: problems.length > 0 ? [...new Set(problems)].join("; ").slice(0, 400) : null };
}

/**
 * GPU compute processes of every user (`GPUAPP` lines of procs.py). `apps` is
 * null when the list is missing or incomplete, which must not read as "no
 * processes"; `error` then says why.
 */
export function parseGpuApps(stdout: string): { apps: GpuApp[] | null; error: string | null } {
  const lines = stdout.split("\n").map((line) => line.split("\t"));
  const verdict = lines.find((f) => f[0] === "GPUAPPS");
  if (!verdict) return { apps: null, error: "the process scan did not finish" };
  if (verdict[1] !== "ok") return { apps: null, error: verdict.slice(2).join(" ").trim().slice(0, 200) || "nvidia-smi did not list the processes" };
  return {
    apps: lines
      .filter((f) => f[0] === "GPUAPP" && f.length >= 6)
      .map((f) => ({
        pid: Number(f[1]) || 0,
        user: f[2] || "?",
        mine: f[3] === "1",
        gpuMiB: Number(f[4]) || 0,
        jobId: f[5] && f[5] !== "-" ? f[5] : null,
        command: f.slice(6).join(" "),
      })),
    error: null,
  };
}
