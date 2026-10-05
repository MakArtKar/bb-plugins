// SSH transport with the connection policy of the GPU Monitor plugin.
//
// ZIH login nodes penalize a source address for connections dropped before
// login (sshd PerSourcePenalties). So: one multiplexed master per alias,
// shared with GPU Monitor through the same ControlPath and kept for 30 min;
// no connection while the Mac is asleep, in DarkWake, or offline; no retry in
// the same cycle; a refusal pauses that server for 10 min, other failures
// back off exponentially.
import { spawn, spawnSync } from "node:child_process";
import { homedir, networkInterfaces } from "node:os";

export const mux = [
  "-o",
  "ControlMaster=auto",
  "-o",
  "ControlPath=/tmp/bb-gpumon-%C",
  "-o",
  "ControlPersist=1800",
];
export const BASE = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10", "-T"];
/** Older OpenSSH clients log the penalty refusal only at debug level. */
const DIAG = ["-o", "LogLevel=DEBUG1"];

export type Exec = { code: number | null; stdout: string; stderr: string };

export function run(command: string, args: string[], stdin: string, timeoutMs: number): Promise<Exec> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    // Hold an idle-sleep assertion while ssh runs: a login abandoned by sleep
    // counts as a penalty at ZIH.
    if (process.platform === "darwin" && command === "ssh" && child.pid !== undefined) {
      spawn("caffeinate", ["-i", "-w", String(child.pid)], { stdio: "ignore" }).on("error", () => {});
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      stderr += `\ntimed out after ${timeoutMs / 1000}s`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

export const PENALTY = /Not allowed at this time/i;
export const PENALTY_MS = 10 * 60_000;

const NOISE = [
  /^debug\d?:/,
  /^Connection closed by UNKNOWN port/,
  /^Pseudo-terminal will not be allocated/,
  /^Warning: Permanently added/,
];
/** The useful tail of ssh stderr, without debug lines and generic trailers. */
export function lastLines(text: string): string {
  const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean);
  const useful = lines.filter((line) => !NOISE.some((pattern) => pattern.test(line)));
  if (useful.length > 0) return useful.slice(-2).join(" ").slice(0, 300);
  return /timed out/.test(text) ? "connection timed out" : "connection failed";
}

export type Target = { alias: string; hostName: string; user: string | null; identityFiles: string[] };

/** Resolve an alias with `ssh -G` (local, no connection). */
export async function resolveTarget(alias: string): Promise<Target | string> {
  const resolved = await run("ssh", ["-G", alias], "", 10_000);
  if (resolved.code !== 0) return lastLines(resolved.stderr) || "ssh -G failed";
  const target: Target = { alias, hostName: alias, user: null, identityFiles: [] };
  for (const line of resolved.stdout.split("\n")) {
    const [key, ...rest] = line.trim().split(" ");
    const value = rest.join(" ");
    if (key === "hostname") target.hostName = value;
    if (key === "user") target.user = value;
    if (key === "identityfile") target.identityFiles.push(value.replace(/^~/, homedir()));
  }
  return target;
}

/** Run a script on an alias (`ssh <alias> bash -s`) or locally. */
export function runOnHost(host: string, script: string, timeoutMs: number): Promise<Exec> {
  if (host === "local") return run("bash", ["-s"], script, timeoutMs);
  return run("ssh", [...mux, ...BASE, ...DIAG, host, "bash -s"], script, timeoutMs);
}

/**
 * Run a command on a compute node through the login alias, with its user
 * and keys. pam_slurm_adopt puts the session into the job's extern step,
 * which sees every job GPU (an `srun --overlap` step sees one fewer).
 */
export function runOnNode(target: Target, node: string, command: string, timeoutMs: number): Promise<Exec> {
  const args = [...BASE, ...DIAG, "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new"];
  args.push("-o", "UserKnownHostsFile=/tmp/bb-gpumon-known_hosts");
  if (target.user) args.push("-l", target.user);
  for (const file of target.identityFiles) args.push("-i", file);
  const proxy = ["ssh", ...mux, ...BASE, "-W", "%h:%p", target.alias].map((part) => part.replace(/%C/g, "%%C")).join(" ");
  args.push("-o", `ProxyCommand=${proxy}`, node, command);
  return run("ssh", args, "", timeoutMs);
}

/** macOS: fully awake (not DarkWake) and not about to sleep with the lid closed. */
function fullyAwake(): boolean {
  if (process.platform !== "darwin") return true;
  const state = spawnSync("pmset", ["-g", "systemstate"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
  if (state !== "" && !/Capabilities are:.*\bGraphics\b/.test(state)) return false;
  const lid = spawnSync("ioreg", ["-r", "-k", "AppleClamshellState", "-d", "4"], { encoding: "utf8", timeout: 3000 }).stdout ?? "";
  return !(/"AppleClamshellState" = Yes/.test(lid) && /"AppleClamshellCausesSleep" = Yes/.test(lid));
}

export const networkUp = () =>
  Object.values(networkInterfaces())
    .flat()
    .some(
      (address) =>
        address !== undefined &&
        !address.internal &&
        (address.family === "IPv4" ? !address.address.startsWith("169.254.") : !address.address.startsWith("fe80")),
    );

/** Why no connection may be opened now, or null. */
export function blockedReason(): string | null {
  if (!networkUp()) return "no network";
  if (!fullyAwake()) return "computer asleep or lid closed";
  return null;
}
