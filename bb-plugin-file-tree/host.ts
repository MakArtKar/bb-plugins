// Host entry: lists the Files panel's directories and computes the Review
// panel's diffs on the machine that owns the workspace.
//
// Git modes (all, committed, uncommitted, one commit) run read-only git
// commands in the workspace or one of its submodules. Untracked files enter
// the diff through intent-to-add entries in a temporary copy of the index;
// the only object git writes for them (the empty blob) goes to a temporary
// object directory, so the repository itself is never written.
//
// The "Last step" mode keeps per-environment shadow git repositories under the
// plugin data dir. Each thread gets refs/bb/<thread>/before (taken when a turn
// starts) and refs/bb/<thread>/after (taken when it ends); each submodule gets
// the same pair under refs/bb/<thread>/sub/<key>/ with its own index file. The
// workspace's own .git is never touched.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, type ChangedFile, type Entry, type Changes, type ChangesTarget, type Commit, type Diff, type Repo } from "./contract";

const MAX_FILES = 300;
const MAX_FILE_PATCH_BYTES = 256 * 1024;
const MAX_TOTAL_PATCH_BYTES = 4 * 1024 * 1024;
/** Limits for the side texts sent along with patches (highlighting only). */
const MAX_SIDE_BYTES = 512 * 1024;
const MAX_TOTAL_SIDE_BYTES = 8 * 1024 * 1024;
/** Files with more changed lines are listed without a patch. */
const MAX_PATCH_LINES = 20_000;
const MAX_UNTRACKED = 5_000;
const MAX_COMMITS = 200;
const MAX_SUBMODULES = 50;
const MAX_SUBMODULE_DEPTH = 4;
const EMPTY_TREE = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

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

// Inherited values would point git at another repository or index.
const GIT_LOCATION_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

const locks = new Map<string, Promise<unknown>>();

/** Serializes git operations per shadow repository (they share index files). */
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

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  for (const name of GIT_LOCATION_VARIABLES) delete env[name];
  return { ...env, ...extra };
}

function runGit(args: string[], cwd: string, signal: AbortSignal, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      ["-c", "core.quotepath=false", ...args],
      { cwd, env: gitEnv(env), maxBuffer: 256 * 1024 * 1024, timeout: 120_000, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`));
        } else {
          resolvePromise(stdout);
        }
      },
    );
  });
}

/** A work tree snapshotted into the shared shadow repository of its environment. */
interface Shadow {
  gitDir: string;
  workTree: string;
  /** Own index for a submodule; undefined uses the shadow repository's index. */
  indexFile?: string;
}

function git(shadow: Shadow, args: string[], signal: AbortSignal, env: Record<string, string> = {}): Promise<string> {
  return runGit(
    [
      `--git-dir=${shadow.gitDir}`,
      `--work-tree=${shadow.workTree}`,
      "-c", "core.autocrlf=false",
      "-c", "core.safecrlf=false",
      "-c", "user.name=bb-file-tree",
      "-c", "user.email=bb-file-tree@localhost",
      ...args,
    ],
    shadow.workTree,
    signal,
    shadow.indexFile ? { ...env, GIT_INDEX_FILE: shadow.indexFile } : env,
  );
}

function shadowGitDir(dataDir: string, environmentId: string): string {
  return join(dataDir, "snapshots", `${safeSegment(environmentId)}.git`);
}

async function openShadow(dataDir: string, environmentId: string, workTree: string, signal: AbortSignal): Promise<Shadow> {
  const gitDir = shadowGitDir(dataDir, environmentId);
  const shadow = { gitDir, workTree };
  if (existsSync(join(gitDir, "HEAD"))) return shadow;
  // Under the lock, so a snapshot and a panel request cannot both initialize
  // it; an empty template keeps git from copying hooks and info/exclude.
  await withLock(gitDir, async () => {
    if (existsSync(join(gitDir, "HEAD"))) return;
    await mkdir(gitDir, { recursive: true });
    await git(shadow, ["init", "-q", "--template="], signal);
    await git(shadow, ["config", "core.bare", "false"], signal);
    await git(shadow, ["config", "gc.auto", "0"], signal);
    await mkdir(join(gitDir, "info"), { recursive: true });
    await writeFile(join(gitDir, "info", "exclude"), `${DEFAULT_EXCLUDES.join("\n")}\n`);
  });
  return shadow;
}

/** Stable ref-safe key of a submodule path. */
function submoduleKey(path: string): string {
  return createHash("sha1").update(path).digest("hex").slice(0, 16);
}

/** The shadow of the workspace root (`repo` "") or of one of its submodules. */
function shadowOf(root: Shadow, repo: string): Shadow {
  if (!repo) return root;
  return { gitDir: root.gitDir, workTree: join(root.workTree, repo), indexFile: join(root.gitDir, `index-${submoduleKey(repo)}`) };
}

function threadRefs(threadId: string): string {
  return `refs/bb/${safeSegment(threadId)}/`;
}

function refName(threadId: string, repo: string, kind: "before" | "after"): string {
  return repo ? `${threadRefs(threadId)}sub/${submoduleKey(repo)}/${kind}` : `${threadRefs(threadId)}${kind}`;
}

async function resolveRef(shadow: Shadow, ref: string, signal: AbortSignal): Promise<string | null> {
  try {
    return (await git(shadow, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], signal)).trim() || null;
  } catch {
    return null;
  }
}

async function deleteRefs(shadow: Shadow, prefix: string, signal: AbortSignal) {
  const refs = (await git(shadow, ["for-each-ref", "--format=%(refname)", prefix], signal).catch(() => ""))
    .split("\n")
    .filter(Boolean);
  for (const ref of refs) {
    await git(shadow, ["update-ref", "-d", ref], signal).catch(() => undefined);
  }
}

async function writeWorkTree(shadow: Shadow, signal: AbortSignal): Promise<string> {
  await git(shadow, ["add", "-A", "--ignore-errors", "--", "."], signal).catch(async (error) => {
    // --ignore-errors still exits non-zero when some file was unreadable; the
    // index holds everything else, so continue unless it is empty.
    if (!(await git(shadow, ["ls-files", "-s"], signal).catch(() => ""))) throw error;
  });
  return (await git(shadow, ["write-tree"], signal)).trim();
}

async function takeSnapshot(
  shadow: Shadow,
  threadId: string,
  repo: string,
  kind: "before" | "after",
  signal: AbortSignal,
): Promise<boolean> {
  if (!existsSync(shadow.workTree)) return false;
  if (kind === "after" && !(await resolveRef(shadow, refName(threadId, repo, "before"), signal))) return false;
  const tree = await writeWorkTree(shadow, signal);
  const commit = (await git(shadow, ["commit-tree", tree, "-m", `${kind} ${threadId} ${repo}`], signal)).trim();
  await git(shadow, ["update-ref", refName(threadId, repo, kind), commit], signal);
  if (kind === "before") {
    await git(shadow, ["update-ref", "-d", refName(threadId, repo, "after")], signal).catch(() => undefined);
  }
  return true;
}

async function commitTime(shadow: Shadow, commit: string, signal: AbortSignal): Promise<number> {
  return Number((await git(shadow, ["show", "-s", "--format=%ct", commit], signal)).trim()) * 1000;
}

/** Relative path without empty, `.`, or `..` segments. */
function isSafeRelativePath(path: string): boolean {
  return path !== "" && !path.startsWith("/") && !path.includes("\\") && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** Submodules of `root`, depth-first, with paths relative to `root`. */
async function listSubmodules(root: string, signal: AbortSignal): Promise<Repo[]> {
  const found: Repo[] = [];
  async function visit(dir: string, prefix: string, depth: number) {
    if (depth > MAX_SUBMODULE_DEPTH || !existsSync(join(dir, ".gitmodules"))) return;
    const output = await runGit(
      ["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.path$"],
      dir,
      signal,
    ).catch(() => "");
    const paths = output
      .split("\0")
      .map((entry) => entry.slice(entry.indexOf("\n") + 1).replace(/\/+$/, ""))
      .filter(isSafeRelativePath)
      .sort();
    for (const relative of paths) {
      if (found.length >= MAX_SUBMODULES) return;
      const path = prefix ? `${prefix}/${relative}` : relative;
      if (found.some((repo) => repo.path === path)) continue;
      const initialized = existsSync(join(dir, relative, ".git"));
      found.push({ path, name: path, initialized });
      if (initialized) await visit(join(dir, relative), path, depth + 1);
    }
  }
  await visit(root, "", 1);
  return found;
}

/** The closest repository that contains `repo` ("" for the workspace root). */
function parentRepo(repo: string, repos: readonly Repo[]): string {
  let parent = "";
  for (const candidate of repos) {
    if (candidate.path && repo.startsWith(`${candidate.path}/`) && candidate.path.length > parent.length) {
      parent = candidate.path;
    }
  }
  return parent;
}

/** Quotes a diff header path the way git does for unusual characters. */
function quotePath(path: string): string {
  if (!/["\\\x00-\x1f\x7f]/.test(path)) return path;
  const named: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" };
  const escaped = [...path]
    .map((char) => named[char] ?? (char < " " || char === "\x7f" ? `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}` : char))
    .join("");
  return `"${escaped}"`;
}

/** Splits `git diff -p` output into per-file chunks. */
function splitPatch(patch: string): string[] {
  const starts: number[] = [];
  const pattern = /^diff --git /gm;
  for (let match = pattern.exec(patch); match; match = pattern.exec(patch)) starts.push(match.index);
  return starts.map((start, index) => patch.slice(start, starts[index + 1] ?? patch.length));
}

interface DiffEntry {
  status: string;
  path: string;
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
}

/** Parses `--raw --numstat -z` output: all raw records, then all numstat records. */
function parseRawNumstat(output: string): DiffEntry[] {
  const fields = output.split("\0");
  const entries: DiffEntry[] = [];
  let index = 0;
  while (index < fields.length && fields[index]!.startsWith(":")) {
    const status = fields[index++]!.split(" ").pop() ?? "M";
    const kind = status[0] ?? "M";
    if (kind === "R" || kind === "C") {
      const oldPath = fields[index++] ?? "";
      entries.push({ status: kind, oldPath, path: fields[index++] ?? "", additions: 0, deletions: 0, binary: false });
    } else {
      entries.push({ status: kind, oldPath: null, path: fields[index++] ?? "", additions: 0, deletions: 0, binary: false });
    }
  }
  for (const entry of entries) {
    const stat = fields[index++] ?? "";
    // A rename's numstat record ends with an empty path; both paths follow.
    if (stat.endsWith("\t")) index += 2;
    const [additions, deletions] = stat.split("\t");
    if (additions === "-" && deletions === "-") {
      entry.binary = true;
    } else {
      entry.additions = Number(additions) || 0;
      entry.deletions = Number(deletions) || 0;
    }
  }
  return entries;
}

type Runner = (args: string[], env?: Record<string, string>) => Promise<string>;

const DIFF_OPTIONS = ["-M", "--no-color", "--no-ext-diff", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/"];

/**
 * The two sides of a diff: revisions (commits or trees) readable with
 * `git cat-file`, or for the new side the work tree at `dir`.
 */
type Sides = { old: string; new: string } | { old: string; workTree: string };

/** Last line of each side covered by the hunks of a patch; 0 when a side has none. */
function hunkEnds(patch: string): { old: number; new: number } {
  const ends = { old: 0, new: 0 };
  for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    ends.old = Math.max(ends.old, Number(match[1]) + Number(match[2] ?? 1) - 1);
    ends.new = Math.max(ends.new, Number(match[3]) + Number(match[4] ?? 1) - 1);
  }
  return ends;
}

/** The first `lines` lines of `text`, or null when it is not text or too large. */
function headLines(text: string | null, lines: number): string | null {
  if (text === null || lines <= 0 || text.includes("\0")) return null;
  let end = -1;
  for (let line = 0; line < lines; line++) {
    end = text.indexOf("\n", end + 1);
    if (end === -1) {
      end = text.length;
      break;
    }
  }
  const head = text.slice(0, end);
  return Buffer.byteLength(head) <= MAX_SIDE_BYTES ? head : null;
}

/** Reads each side of `file` through the end of its last hunk, for highlighting. */
async function readSides(run: Runner, sides: Sides, file: ChangedFile, patch: string): Promise<ChangedFile["sides"]> {
  const ends = hunkEnds(patch);
  const blob = (rev: string, path: string) => run(["cat-file", "blob", `${rev}:${path}`]).catch(() => null);
  const readNew = async () => {
    if ("new" in sides) return blob(sides.new, file.path);
    const path = join(sides.workTree, file.path);
    if (!(await lstat(path).then((info) => info.isFile(), () => false))) return null;
    return readFile(path, "utf8").catch(() => null);
  };
  const [oldText, newText] = await Promise.all([
    file.status === "A" || ends.old === 0 ? null : blob(sides.old, file.oldPath ?? file.path),
    file.status === "D" || ends.new === 0 ? null : readNew(),
  ]);
  return { old: headLines(oldText, ends.old), new: headLines(newText, ends.new) };
}

/** Lists and patches the changes of one diff invocation (`git diff …` or `git diff-tree …`). */
async function collectDiff(run: Runner, diffArgs: string[], sides: Sides, alreadyTruncated = false) {
  const entries = parseRawNumstat(await run([...diffArgs, ...DIFF_OPTIONS, "--raw", "--numstat", "-z"]));
  const truncated = alreadyTruncated || entries.length > MAX_FILES;
  const shown = entries.slice(0, MAX_FILES);

  const patchable = shown.filter((entry) => !entry.binary && entry.additions + entry.deletions <= MAX_PATCH_LINES);
  let patch = "";
  if (patchable.length === entries.length) {
    patch = await run([...diffArgs, ...DIFF_OPTIONS, "-p"]);
  } else if (patchable.length > 0) {
    const paths = patchable.flatMap((entry) => (entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]));
    patch = await run([...diffArgs, ...DIFF_OPTIONS, "-p", "--", ...paths], { GIT_LITERAL_PATHSPECS: "1" });
  }

  // Chunks are matched by their header line, so a file without a chunk (an
  // unmerged path) cannot shift the rest.
  const chunks = new Map<string, string>();
  for (const chunk of splitPatch(patch)) {
    const header = chunk.slice(0, chunk.indexOf("\n") === -1 ? chunk.length : chunk.indexOf("\n"));
    chunks.set(header, chunk);
  }
  let budget = MAX_TOTAL_PATCH_BYTES;
  const files: ChangedFile[] = shown.map((entry) => {
    const header = `diff --git ${quotePath(`a/${entry.oldPath ?? entry.path}`)} ${quotePath(`b/${entry.path}`)}`;
    const chunk = chunks.get(header) ?? null;
    const binary = entry.binary || (chunk !== null && /^Binary files .* differ$/m.test(chunk));
    const size = chunk === null ? 0 : Buffer.byteLength(chunk);
    const fits = chunk !== null && !binary && size <= MAX_FILE_PATCH_BYTES && size <= budget;
    if (fits) budget -= size;
    return { ...entry, binary, patch: fits ? chunk : null, sides: null };
  });

  let sideBudget = MAX_TOTAL_SIDE_BYTES;
  for (let start = 0; start < files.length; start += 8) {
    await Promise.all(
      files.slice(start, start + 8).map(async (file) => {
        if (file.patch === null) return;
        const read = await readSides(run, sides, file, file.patch);
        const size = Buffer.byteLength(read?.old ?? "") + Buffer.byteLength(read?.new ?? "");
        if (!read || size > sideBudget) return;
        sideBudget -= size;
        file.sides = read;
      }),
    );
  }
  return { files, truncated };
}

function readyDiff(collected: { files: ChangedFile[]; truncated: boolean }): Diff {
  return { state: "ready", ...collected, running: false, beforeAt: null, afterAt: null };
}

async function resolveCommit(dir: string, rev: string, signal: AbortSignal): Promise<string | null> {
  try {
    return (await runGit(["rev-parse", "--verify", "-q", `${rev}^{commit}`], dir, signal)).trim() || null;
  } catch {
    return null;
  }
}

async function emptyTree(dir: string, signal: AbortSignal): Promise<string> {
  const format = await runGit(["rev-parse", "--show-object-format"], dir, signal).catch(() => "sha1");
  return format.trim() === "sha256" ? EMPTY_TREE.sha256 : EMPTY_TREE.sha1;
}

/** Diff from `from` (a commit or tree) to the working tree, untracked files included. */
async function workingTreeDiff(dir: string, from: string, tempDir: string, signal: AbortSignal) {
  await mkdir(tempDir, { recursive: true });
  const scratch = await mkdtemp(join(tempDir, "diff-"));
  try {
    const gitPath = async (name: string) => resolve(dir, (await runGit(["rev-parse", "--git-path", name], dir, signal)).trim());
    const index = await gitPath("index");
    const env = {
      GIT_INDEX_FILE: join(scratch, "index"),
      GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: await gitPath("objects"),
    };
    await mkdir(env.GIT_OBJECT_DIRECTORY);
    if (existsSync(index)) await copyFile(index, env.GIT_INDEX_FILE);

    // Directories ending in "/" are nested repositories that are not submodules.
    const untracked = (await runGit(["ls-files", "-z", "--others", "--exclude-standard"], dir, signal))
      .split("\0")
      .filter((path) => path && !path.endsWith("/"));
    const added = untracked.slice(0, MAX_UNTRACKED);
    const addEnv = { ...env, GIT_LITERAL_PATHSPECS: "1" };
    for (let start = 0; start < added.length; start += 500) {
      const batch = added.slice(start, start + 500);
      await runGit(["add", "-N", "--", ...batch], dir, signal, addEnv).catch(async () => {
        // A file may vanish between listing and adding; add the rest one by one.
        for (const path of batch) await runGit(["add", "-N", "--", path], dir, signal, addEnv).catch(() => undefined);
      });
    }
    return await collectDiff(
      (args, extra) => runGit(args, dir, signal, { ...env, ...extra }),
      ["diff", "--relative", from],
      { old: from, workTree: dir },
      untracked.length > added.length,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

interface Base {
  label: string;
  sha: string;
}

async function firstMergeBase(dir: string, head: string, candidates: string[], signal: AbortSignal): Promise<Base | null> {
  for (const name of new Set(candidates)) {
    const tip = await resolveCommit(dir, name, signal);
    if (!tip) continue;
    const mergeBase = await runGit(["merge-base", head, tip], dir, signal).then((out) => out.trim(), () => "");
    if (mergeBase) return { label: name, sha: mergeBase };
  }
  return null;
}

async function defaultBranches(dir: string, signal: AbortSignal): Promise<string[]> {
  const remoteHead = await runGit(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], dir, signal).then(
    (out) => out.trim(),
    () => "",
  );
  return [...(remoteHead ? [remoteHead] : []), "main", "master", "origin/main", "origin/master"];
}

interface RepoContext {
  root: string;
  repos: readonly Repo[];
  mergeBaseBranch: string | null;
  signal: AbortSignal;
  bases: Map<string, Promise<Base | null>>;
}

function repoDir(context: RepoContext, repo: string): string {
  return repo ? join(context.root, repo) : context.root;
}

/**
 * Where "all" and "committed" start. The workspace root uses the merge base
 * with the environment's base branch. A submodule uses the merge base with the
 * commit its parent pinned at the parent's base, so its diff explains the
 * parent's submodule pointer change; without one it falls back to its own
 * default branch.
 */
function resolveBase(context: RepoContext, repo: string): Promise<Base | null> {
  let base = context.bases.get(repo);
  if (!base) {
    base = computeBase(context, repo);
    context.bases.set(repo, base);
  }
  return base;
}

async function computeBase(context: RepoContext, repo: string): Promise<Base | null> {
  const { signal } = context;
  const dir = repoDir(context, repo);
  const head = await resolveCommit(dir, "HEAD", signal);
  if (!head) return null;
  if (!repo) {
    const branch = context.mergeBaseBranch;
    const configured = branch ? [branch, ...(branch.startsWith("origin/") ? [] : [`origin/${branch}`])] : [];
    return firstMergeBase(dir, head, [...configured, ...(await defaultBranches(dir, signal))], signal);
  }
  const parent = parentRepo(repo, context.repos);
  const parentBase = await resolveBase(context, parent);
  if (parentBase) {
    const relative = parent ? repo.slice(parent.length + 1) : repo;
    const entry = await runGit(["ls-tree", "-z", "--full-tree", parentBase.sha, "--", relative], repoDir(context, parent), signal)
      .catch(() => "");
    const pinned = /^160000 commit ([0-9a-f]+)\t/.exec(entry)?.[1];
    if (pinned && (await resolveCommit(dir, pinned, signal))) {
      const pinnedBase = await firstMergeBase(dir, head, [pinned], signal);
      if (pinnedBase) {
        const label = parentBase.label.endsWith(" (pinned)") ? parentBase.label : `${parentBase.label} (pinned)`;
        return { label, sha: pinnedBase.sha };
      }
    }
  }
  return firstMergeBase(dir, head, await defaultBranches(dir, signal), signal);
}

async function listCommits(dir: string, base: string | null, signal: AbortSignal): Promise<Commit[]> {
  const range = base ? [`${base}..HEAD`] : ["HEAD"];
  const output = await runGit(
    ["log", "--no-show-signature", "--format=%H%x1f%h%x1f%s%x1e", `--max-count=${base ? MAX_COMMITS : 20}`, ...range, "--"],
    dir,
    signal,
  ).catch(() => "");
  return output
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha = "", shortSha = "", subject = ""] = record.split("\x1f");
      return { sha, shortSha, subject };
    });
}

async function lastStepDiff(root: Shadow, threadId: string, repo: string, signal: AbortSignal): Promise<Diff> {
  const shadow = shadowOf(root, repo);
  return withLock(shadow.gitDir, async () => {
    const before = await resolveRef(shadow, refName(threadId, repo, "before"), signal);
    if (!before) {
      return { state: "none" as const, message: "The next message you send will record the state before the step." };
    }
    const after = await resolveRef(shadow, refName(threadId, repo, "after"), signal);
    const afterTree = after
      ? `${after}^{tree}`
      : existsSync(shadow.workTree)
        ? await writeWorkTree(shadow, signal)
        : `${before}^{tree}`;
    const collected = await collectDiff(
      (args, env) => git(shadow, args, signal, env),
      ["diff-tree", "-r", `${before}^{tree}`, afterTree],
      { old: `${before}^{tree}`, new: afterTree },
    );
    return {
      state: "ready" as const,
      ...collected,
      running: after === null,
      beforeAt: await commitTime(shadow, before, signal),
      afterAt: after ? await commitTime(shadow, after, signal) : null,
    };
  });
}

async function gitDiff(
  context: RepoContext,
  repo: string,
  target: Exclude<ChangesTarget, { type: "last-step" }>,
  head: string | null,
  base: Base | null,
  tempDir: string,
): Promise<Diff> {
  const { signal } = context;
  const dir = repoDir(context, repo);
  const run: Runner = (args, env) => runGit(args, dir, signal, env);
  switch (target.type) {
    case "uncommitted":
      return readyDiff(await workingTreeDiff(dir, head ?? (await emptyTree(dir, signal)), tempDir, signal));
    case "all":
      if (head && !base) return { state: "none", message: "No base branch found for this repository." };
      return readyDiff(await workingTreeDiff(dir, base?.sha ?? (await emptyTree(dir, signal)), tempDir, signal));
    case "committed":
      if (!head) return { state: "none", message: "No commits yet." };
      if (!base) return { state: "none", message: "No base branch found for this repository." };
      return readyDiff(await collectDiff(run, ["diff", "--relative", base.sha, head], { old: base.sha, new: head }));
    case "commit": {
      const commit = await resolveCommit(dir, target.sha, signal);
      if (!commit) return { state: "none", message: `Commit ${target.sha.slice(0, 7)} is not in this repository.` };
      const parent = (await resolveCommit(dir, `${commit}^1`, signal)) ?? (await emptyTree(dir, signal));
      return readyDiff(await collectDiff(run, ["diff", "--relative", parent, commit], { old: parent, new: commit }));
    }
  }
}

/** Entries of `dir`, dotfiles included; a symlink takes the kind of its target. */
async function listDirectory(dir: string): Promise<Entry[]> {
  const dirents = await readdir(dir, { withFileTypes: true });
  return Promise.all(
    dirents.map(async (dirent): Promise<Entry> => {
      const path = join(dir, dirent.name);
      const isDirectory = dirent.isSymbolicLink()
        ? await stat(path).then((target) => target.isDirectory(), () => false)
        : dirent.isDirectory();
      return { kind: isDirectory ? "directory" : "file", name: dirent.name, path };
    }),
  );
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    directory: async ({ root, path }) => {
      const inside = relative(resolve(root), resolve(path));
      if (inside.split(sep)[0] === ".." || isAbsolute(inside)) throw new Error("The path is outside the workspace.");
      return { entries: await listDirectory(resolve(path)) };
    },

    snapshot: async ({ environmentId, threadId, path, kind }, context) => {
      const signal = context.signal;
      if (!existsSync(path)) return { taken: false };
      const root = await openShadow(context.experimental_paths.dataDir, environmentId, path, signal);
      const submodules = (await listSubmodules(path, signal).catch(() => [])).filter((repo) => repo.initialized);
      return withLock(root.gitDir, async () => {
        // A new step must not show submodule snapshots of an older one.
        if (kind === "before") await deleteRefs(root, `${threadRefs(threadId)}sub/`, signal);
        if (!(await takeSnapshot(root, threadId, "", kind, signal))) return { taken: false };
        for (const submodule of submodules) {
          if (signal.aborted) break;
          // One unreadable submodule must not cost the others their snapshot.
          await takeSnapshot(shadowOf(root, submodule.path), threadId, submodule.path, kind, signal).catch(() => undefined);
        }
        return { taken: true };
      });
    },

    changes: async ({ environmentId, threadId, path, repo, target, mergeBaseBranch }, context): Promise<Changes> => {
      const signal = context.signal;
      const exists = existsSync(path);
      const repos: Repo[] = [
        { path: "", name: basename(path) || path, initialized: true },
        ...(exists ? await listSubmodules(path, signal).catch(() => []) : []),
      ];
      const selected = repos.find((candidate) => candidate.path === repo && candidate.initialized)?.path ?? "";
      const repoContext: RepoContext = { root: path, repos, mergeBaseBranch, signal, bases: new Map() };
      const dir = repoDir(repoContext, selected);

      const isGit =
        exists && (await runGit(["rev-parse", "--is-inside-work-tree"], dir, signal).then((out) => out.trim() === "true", () => false));
      let head: string | null = null;
      let headLabel: string | null = null;
      let base: Base | null = null;
      let commits: Commit[] = [];
      if (isGit) {
        head = await resolveCommit(dir, "HEAD", signal);
        const branch = await runGit(["symbolic-ref", "-q", "--short", "HEAD"], dir, signal).then((out) => out.trim(), () => "");
        headLabel = branch || (head ? head.slice(0, 7) : null);
        base = head ? await resolveBase(repoContext, selected) : null;
        commits = head ? await listCommits(dir, base?.sha ?? null, signal) : [];
      }

      let diff: Diff;
      if (target.type === "last-step") {
        const root = await openShadow(context.experimental_paths.dataDir, environmentId, path, signal);
        diff = await lastStepDiff(root, threadId, selected, signal);
      } else if (!isGit) {
        diff = { state: "none", message: "Not a git repository. Only Last step is available here." };
      } else {
        diff = await gitDiff(repoContext, selected, target, head, base, context.experimental_paths.tempDir);
      }

      return { repos, repo: { path: selected, isGit, head: headLabel, base, commits }, diff };
    },

    forget: async ({ environmentId, threadId }, context) => {
      const gitDir = shadowGitDir(context.experimental_paths.dataDir, environmentId);
      if (!existsSync(join(gitDir, "HEAD"))) return { ok: true };
      const shadow = { gitDir, workTree: context.experimental_paths.tempDir };
      await mkdir(shadow.workTree, { recursive: true });
      await withLock(gitDir, () => deleteRefs(shadow, threadRefs(threadId), context.signal));
      return { ok: true };
    },
  },
});
