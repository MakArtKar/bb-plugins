// Host entry: keeps per-environment shadow git repositories under the plugin
// data dir. Each thread gets refs/bb/<thread>/before (taken when a turn
// starts) and refs/bb/<thread>/after (taken when it ends). The workspace's own
// .git is never touched.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, type StepFile } from "./contract";

const MAX_FILES = 300;
const MAX_FILE_PATCH_BYTES = 256 * 1024;
const MAX_TOTAL_PATCH_BYTES = 4 * 1024 * 1024;

// Excluded on top of the workspace's own .gitignore files.
const DEFAULT_EXCLUDES = [
  "node_modules/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".pnpm-store/",
  ".mypy_cache/",
  ".pytest_cache/",
  ".next/",
  ".turbo/",
  ".DS_Store",
  ".claude/worktrees/",
];

const locks = new Map<string, Promise<unknown>>();

/** Serializes git operations per shadow repository (they share one index). */
function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  locks.set(key, next);
  return next.finally(() => {
    if (locks.get(key) === next) locks.delete(key);
  });
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

interface Repo {
  gitDir: string;
  workTree: string;
}

function git(repo: Repo, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [
        `--git-dir=${repo.gitDir}`,
        `--work-tree=${repo.workTree}`,
        "-c", "core.autocrlf=false",
        "-c", "core.quotepath=false",
        "-c", "core.safecrlf=false",
        "-c", "user.name=bb-file-tree",
        "-c", "user.email=bb-file-tree@localhost",
        ...args,
      ],
      { cwd: repo.workTree, maxBuffer: 256 * 1024 * 1024, timeout: 120_000, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

async function openRepo(dataDir: string, environmentId: string, workTree: string, signal: AbortSignal): Promise<Repo> {
  const gitDir = join(dataDir, "snapshots", `${safeSegment(environmentId)}.git`);
  const repo = { gitDir, workTree };
  if (!existsSync(join(gitDir, "HEAD"))) {
    await mkdir(gitDir, { recursive: true });
    await git(repo, ["init", "-q"], signal);
    await git(repo, ["config", "core.bare", "false"], signal);
    await git(repo, ["config", "gc.auto", "0"], signal);
    await mkdir(join(gitDir, "info"), { recursive: true });
    await writeFile(join(gitDir, "info", "exclude"), `${DEFAULT_EXCLUDES.join("\n")}\n`);
  }
  return repo;
}

function refName(threadId: string, kind: "before" | "after"): string {
  return `refs/bb/${safeSegment(threadId)}/${kind}`;
}

async function resolveRef(repo: Repo, ref: string, signal: AbortSignal): Promise<string | null> {
  try {
    return (await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], signal)).trim() || null;
  } catch {
    return null;
  }
}

async function writeWorkTree(repo: Repo, signal: AbortSignal): Promise<string> {
  await git(repo, ["add", "-A", "--ignore-errors", "--", "."], signal).catch(async (error) => {
    // --ignore-errors still exits non-zero when some file was unreadable; the
    // index holds everything else, so continue unless it is empty.
    if (!(await git(repo, ["ls-files", "-s"], signal).catch(() => ""))) throw error;
  });
  return (await git(repo, ["write-tree"], signal)).trim();
}

async function commitTime(repo: Repo, commit: string, signal: AbortSignal): Promise<number> {
  return Number((await git(repo, ["show", "-s", "--format=%ct", commit], signal)).trim()) * 1000;
}

/** Splits `git diff -p` output into per-file chunks, in output order. */
function splitPatch(patch: string): string[] {
  const chunks: string[] = [];
  const pattern = /^diff --git /gm;
  const starts: number[] = [];
  for (let match = pattern.exec(patch); match; match = pattern.exec(patch)) starts.push(match.index);
  starts.forEach((start, index) => chunks.push(patch.slice(start, starts[index + 1] ?? patch.length)));
  return chunks;
}

function countLines(chunk: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of chunk.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    snapshot: async ({ environmentId, threadId, path, kind }, context) => {
      if (!existsSync(path)) return { taken: false };
      const repo = await openRepo(context.experimental_paths.dataDir, environmentId, path, context.signal);
      return withLock(repo.gitDir, async () => {
        if (kind === "after" && !(await resolveRef(repo, refName(threadId, "before"), context.signal))) {
          return { taken: false };
        }
        const tree = await writeWorkTree(repo, context.signal);
        const commit = (await git(repo, ["commit-tree", tree, "-m", `${kind} ${threadId}`], context.signal)).trim();
        await git(repo, ["update-ref", refName(threadId, kind), commit], context.signal);
        if (kind === "before") {
          await git(repo, ["update-ref", "-d", refName(threadId, "after")], context.signal).catch(() => undefined);
        }
        return { taken: true };
      });
    },

    diff: async ({ environmentId, threadId, path }, context) => {
      const signal = context.signal;
      const repo = await openRepo(context.experimental_paths.dataDir, environmentId, path, signal);
      return withLock(repo.gitDir, async () => {
        const before = await resolveRef(repo, refName(threadId, "before"), signal);
        if (!before) return { state: "none" as const };
        const after = await resolveRef(repo, refName(threadId, "after"), signal);
        const running = after === null;
        const afterTree = after ?? (existsSync(path) ? await writeWorkTree(repo, signal) : before);

        const range = [`${before}^{tree}`, after ? `${after}^{tree}` : afterTree];
        const nameStatus = await git(repo, ["diff-tree", "-r", "-M", "--name-status", "-z", ...range], signal);
        const fields = nameStatus.split("\0");
        const entries: { status: string; path: string; oldPath: string | null }[] = [];
        for (let index = 0; index < fields.length; ) {
          const status = fields[index++] ?? "";
          if (!status) break;
          if (status.startsWith("R") || status.startsWith("C")) {
            const oldPath = fields[index++] ?? "";
            entries.push({ status: status[0]!, oldPath, path: fields[index++] ?? "" });
          } else {
            entries.push({ status, oldPath: null, path: fields[index++] ?? "" });
          }
        }

        const truncated = entries.length > MAX_FILES;
        const shown = entries.slice(0, MAX_FILES);
        const patch = shown.length
          ? await git(repo, ["diff-tree", "-r", "-M", "-p", "--no-color", "--no-ext-diff", ...range], signal)
          : "";
        const chunks = splitPatch(patch);
        let budget = MAX_TOTAL_PATCH_BYTES;
        const files: StepFile[] = shown.map((entry, index) => {
          const chunk = chunks[index] ?? "";
          const binary = /^Binary files .* differ$/m.test(chunk);
          const size = Buffer.byteLength(chunk);
          const fits = !binary && size <= MAX_FILE_PATCH_BYTES && size <= budget;
          if (fits) budget -= size;
          return { ...entry, ...countLines(chunk), binary, patch: fits ? chunk : null };
        });

        return {
          state: "ready" as const,
          running,
          beforeAt: await commitTime(repo, before, signal),
          afterAt: after ? await commitTime(repo, after, signal) : null,
          files,
          truncated,
        };
      });
    },

    forget: async ({ environmentId, threadId }, context) => {
      const gitDir = join(context.experimental_paths.dataDir, "snapshots", `${safeSegment(environmentId)}.git`);
      if (!existsSync(join(gitDir, "HEAD"))) return { ok: true };
      const repo = { gitDir, workTree: context.experimental_paths.tempDir };
      await withLock(gitDir, async () => {
        for (const kind of ["before", "after"] as const) {
          await git(repo, ["update-ref", "-d", refName(threadId, kind)], context.signal).catch(() => undefined);
        }
      });
      return { ok: true };
    },
  },
});
