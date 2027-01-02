import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { access, lstat, mkdir, readlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { RemoveWorktreeRequest, RemoveWorktreeResponse } from '@hapi/protocol/apiTypes';
import { waitForGitIndexLock, waitForGitIndexLockForPaths } from '@/utils/gitIndexLock';
import { isLinkedGitWorktree } from '@/utils/isLinkedGitWorktree';
import {
  type DugongWorktreeConfig,
  filterManagedSharedSymlinkPaths,
  initializeWorktreeSetup,
  loadDugongConfig,
  runWorktreeArchiveHook,
  unlinkSharedDirectorySymlinks,
  type WorktreeSetupResult
} from './worktreeSetup';

const execFileAsync = promisify(execFile);

export type WorktreeInfo = {
  basePath: string;
  worktreePath: string;
  branch: string;
  name: string;
  createdAt: number;
};

type WorktreeResult =
  | { ok: true; info: WorktreeInfo; setup?: WorktreeSetupResult }
  | { ok: false; error: string };

export type RemoveWorktreeResult =
  | { ok: true }
  | { ok: false; error: string };

const MAX_ATTEMPTS = 5;

/**
 * Output ceiling for one git call. execFile's 1 MB default is reached by
 * `git status --porcelain` on a worktree with ~20k changed files, and a
 * truncated answer must not be mistaken for a short one.
 */
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

async function runGit(args: readonly string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync('git', [...args], { cwd, maxBuffer: GIT_MAX_BUFFER });
    return {
      stdout: result.stdout ? result.stdout.toString() : '',
      stderr: result.stderr ? result.stderr.toString() : ''
    };
  } catch (error) {
    const execError = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    const stderr = execError.stderr ? execError.stderr.toString() : '';
    const stdout = execError.stdout ? execError.stdout.toString() : '';
    const message = stderr.trim() || stdout.trim() || execError.message || 'Git command failed';
    throw new Error(message);
  }
}

async function runGitReadOnly(args: readonly string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const fullArgs = args[0] === '--no-optional-locks' ? args : ['--no-optional-locks', ...args];
  return await runGit(fullArgs, cwd);
}

async function resolveRepoRoot(basePath: string): Promise<string> {
  const result = await runGitReadOnly(['rev-parse', '--show-toplevel'], basePath);
  const root = result.stdout.trim();
  if (!root) {
    throw new Error('Unable to resolve Git repository root.');
  }
  return root;
}

function toSlug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned;
}

function formatDatePrefix(date: Date = new Date()): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}${day}`;
}

function normalizeNameHint(nameHint?: string): string | null {
  if (!nameHint) {
    return null;
  }
  const trimmed = nameHint.trim();
  if (!trimmed) {
    return null;
  }
  const slug = toSlug(trimmed);
  return slug ? slug : null;
}

function makeDefaultBaseName(): string {
  const suffix = randomBytes(2).toString('hex');
  return `${formatDatePrefix()}-${suffix}`;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await runGitReadOnly(['show-ref', '--verify', `refs/heads/${branch}`], repoRoot);
    return true;
  } catch {
    return false;
  }
}

async function hasCommits(repoRoot: string): Promise<boolean> {
  try {
    await runGitReadOnly(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], repoRoot);
    return true;
  } catch {
    return false;
  }
}

async function hasGitConfig(repoRoot: string, key: string): Promise<boolean> {
  try {
    const result = await runGitReadOnly(['config', key], repoRoot);
    return result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Give a freshly `git init`-ed repo a root commit so a branch can fork from it.
 *
 * `git worktree add -b` needs a start point, and an unborn HEAD has none
 * ("Not a valid object name: 'HEAD'"). `--orphan` would sidestep this but needs
 * git 2.42+. The commit is empty, so it touches no files. A fallback is
 * supplied for whichever of user.name / user.email the user has not
 * configured; git refuses to commit with either one empty ("empty ident").
 */
async function ensureInitialCommit(repoRoot: string): Promise<void> {
  const identity: string[] = [];
  if (!(await hasGitConfig(repoRoot, 'user.name'))) {
    identity.push('-c', 'user.name=dugong');
  }
  if (!(await hasGitConfig(repoRoot, 'user.email'))) {
    identity.push('-c', 'user.email=dugong@localhost');
  }
  await runGit([...identity, 'commit', '--allow-empty', '--no-verify', '-m', 'Initial commit'], repoRoot);
}

/**
 * Check that a user-supplied base ref names a commit. The ref is free text from
 * the task, so it is passed after `--end-of-options`: a value like `--lock` or
 * `-f` is looked up as a ref (and rejected) instead of being read as an option.
 */
async function verifyBaseRef(repoRoot: string, baseRef: string): Promise<string | null> {
  try {
    await runGitReadOnly(['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`], repoRoot);
    return null;
  } catch {
    return `Base ref "${baseRef}" does not name a commit in ${repoRoot}. Check the branch, tag or sha.`;
  }
}

export async function createWorktree(options: {
  basePath: string;
  nameHint?: string;
  /**
   * Commit-ish the new branch starts from (`main`, a tag, a sha). Omitted, git
   * branches from whatever the primary worktree currently has checked out —
   * which silently inherits any unmerged work sitting there. A task that
   * pins a base ref is asking for a known starting point, so pass it through.
   */
  baseRef?: string;
}): Promise<WorktreeResult> {
  const { basePath, nameHint } = options;
  let baseRef = options.baseRef;
  let repoRoot: string;

  try {
    repoRoot = await resolveRepoRoot(basePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `Path is not a Git repository: ${message}`
    };
  }

  try {
    const lockCheck = await waitForGitIndexLock(repoRoot);
    if (!lockCheck.ok) {
      return {
        ok: false,
        error: lockCheck.message
      };
    }
  } catch (error) {
    return {
      ok: false,
      error: `Failed to check Git index lock: ${errorMessage(error)}`
    };
  }

  if (!(await hasCommits(repoRoot))) {
    try {
      await ensureInitialCommit(repoRoot);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: `Repository has no commits and creating an initial one failed: ${message}`
      };
    }
    // The root commit is the only commit; a pinned ref (e.g. `main` when the
    // unborn branch was `master`) may not exist, so fork from HEAD instead.
    baseRef = undefined;
  }

  if (baseRef) {
    const baseRefError = await verifyBaseRef(repoRoot, baseRef);
    if (baseRefError) {
      return { ok: false, error: baseRefError };
    }
  }

  const repoParent = dirname(repoRoot);
  const repoName = basename(repoRoot);
  const repoWorktreesRoot = join(repoParent, `${repoName}-worktrees`);
  await mkdir(repoWorktreesRoot, { recursive: true });

  const baseName = normalizeNameHint(nameHint) ?? makeDefaultBaseName();

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const name = attempt === 0 ? baseName : `${baseName}-${randomBytes(2).toString('hex')}`;
    const branch = `dugong-${name}`;
    const worktreePath = join(repoWorktreesRoot, name);

    if (await pathExists(worktreePath)) {
      continue;
    }

    if (await branchExists(repoRoot, branch)) {
      continue;
    }

    try {
      const addArgs = ['worktree', 'add', '-b', branch, '--end-of-options', worktreePath];
      if (baseRef) {
        addArgs.push(baseRef);
      }
      await runGit(addArgs, repoRoot);
      const setup = await initializeWorktreeSetup({
        primaryRoot: repoRoot,
        worktreePath,
        worktreeName: name,
        branch
      });
      if (setup.setupPolicy === 'wait-for-setup' && setup.setupOutcome === 'failed') {
        await removeWorktree({ repoRoot, worktreePath, force: true, skipArchiveHook: true });
        await deleteMergedBranch({ repoRoot, branch });
        return {
          ok: false,
          error: setup.setupError ?? 'Worktree setup script failed.'
        };
      }
      return {
        ok: true,
        info: {
          basePath: repoRoot,
          worktreePath,
          branch,
          name,
          createdAt: Date.now()
        },
        setup
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: `Failed to create worktree: ${message}`
      };
    }
  }

  return {
    ok: false,
    error: 'Failed to create worktree after multiple attempts. Try again.'
  };
}

export async function removeWorktree(options: {
  repoRoot: string;
  worktreePath: string;
  force?: boolean;
  branch?: string;
  skipArchiveHook?: boolean;
}): Promise<RemoveWorktreeResult> {
  try {
    const lockCheck = await waitForGitIndexLockForPaths([options.worktreePath, options.repoRoot]);
    if (!lockCheck.ok) {
      return { ok: false, error: lockCheck.message };
    }
    const primaryConfig: DugongWorktreeConfig | null = await loadDugongConfig(options.repoRoot);
    if (options.force !== true && options.skipArchiveHook !== true && primaryConfig?.scripts?.archive) {
      const resolvedBranch = options.branch ?? (await readWorktreeHead(options.worktreePath).catch(() => null))?.branch ?? '';
      const archiveResult = await runWorktreeArchiveHook({
        primaryRoot: options.repoRoot,
        worktreePath: options.worktreePath,
        worktreeName: basename(options.worktreePath),
        branch: resolvedBranch,
        primaryConfig
      });
      if (!archiveResult.ok) {
        return { ok: false, error: archiveResult.error ?? 'Worktree archive script failed.' };
      }
    }
    await unlinkSharedDirectorySymlinks(options.repoRoot, options.worktreePath, primaryConfig);
    await runGit(['worktree', 'remove', '--force', options.worktreePath], options.repoRoot);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }
}

type HiddenIndexEntry = {
  tag: string;
  mode: string;
  oid: string;
  filePath: string;
};

function parsePorcelainStatus(stdout: string): { count: number; paths: Set<string>; untrackedPaths: string[] } {
  const paths = new Set<string>();
  const untrackedPaths: string[] = [];
  if (stdout.length === 0) {
    return { count: 0, paths, untrackedPaths };
  }
  if (!stdout.endsWith('\0')) {
    throw new Error('Incomplete git status output.');
  }

  const tokens = stdout.slice(0, -1).split('\0');
  let count = 0;
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index];
    if (entry.length < 4 || entry[2] !== ' ') {
      throw new Error(`Unexpected git status record: ${entry.slice(0, 80)}`);
    }
    const x = entry[0];
    const y = entry[1];
    const entryPath = entry.slice(3);
    paths.add(entryPath);
    if (x === '?' && y === '?') {
      untrackedPaths.push(entryPath);
    }
    count += 1;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      if (index + 1 >= tokens.length) {
        throw new Error('Incomplete git status rename record.');
      }
      index += 2;
    } else {
      index += 1;
    }
  }
  return { count, paths, untrackedPaths };
}

async function computeRawGitBlobHash(
  filePath: string,
  expectedSize: number,
  algorithm: 'sha1' | 'sha256'
): Promise<string> {
  const hash = createHash(algorithm);
  hash.update(`blob ${expectedSize}\0`);
  let bytesRead = 0;
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      bytesRead += buffer.length;
      hash.update(buffer);
    });
    stream.on('end', () => resolvePromise());
    stream.on('error', reject);
  });
  if (bytesRead !== expectedSize) {
    return '';
  }
  return hash.digest('hex');
}

/**
 * Find tracked files marked `skip-worktree` (`S`/`s`) or `assume-unchanged`
 * (lowercase tag such as `h`) that have real working-tree modifications
 * hidden from `git status`.
 *
 * Unmodified flagged files are ignored (no false positives); command or
 * filesystem read errors throw so callers fail closed.
 */
export async function findHiddenModifiedTrackedFiles(worktreePath: string): Promise<string[]> {
  const result = await runGitReadOnly(['ls-files', '-v', '--stage', '-z'], worktreePath);
  if (result.stdout.length === 0) {
    return [];
  }
  if (!result.stdout.endsWith('\0')) {
    throw new Error('Incomplete git ls-files output.');
  }

  const flagged: HiddenIndexEntry[] = [];
  const records = result.stdout.slice(0, -1).split('\0');
  for (const record of records) {
    const tag = record[0] ?? '';
    const isSkipWorktree = tag === 'S' || tag === 's';
    const isAssumeUnchanged = tag >= 'a' && tag <= 'z';
    if (!isSkipWorktree && !isAssumeUnchanged) {
      continue;
    }

    const match = /^([Sa-z]) (\d{6}) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(record);
    if (!match) {
      throw new Error(`Unexpected git ls-files record: ${record.slice(0, 80)}`);
    }
    const [, matchedTag, mode, oid, stage, filePath] = match;
    if (stage !== '0' || mode === '160000' || mode === '040000') {
      continue;
    }
    flagged.push({ tag: matchedTag, mode, oid, filePath });
  }

  if (flagged.length === 0) {
    return [];
  }

  let coreFileMode: boolean | null = null;
  let coreSymlinks: boolean | null = null;
  let coreSparseCheckout: boolean | null = null;
  const readBoolConfig = async (key: string, defaultValue: 'true' | 'false' = 'true'): Promise<boolean> => {
    const cfg = await runGitReadOnly(['config', '--bool', '--get', `--default=${defaultValue}`, key], worktreePath);
    return cfg.stdout.trim() === 'true';
  };

  const modified: string[] = [];
  for (const entry of flagged) {
    const fullPath = join(worktreePath, entry.filePath);
    let info: Stats;
    try {
      info = await lstat(fullPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // Sparse-checkout omits skip-worktree ('S'/'s') files outside the cone;
        // missing files otherwise represent hidden working-tree deletions.
        if (entry.tag === 'S' || entry.tag === 's') {
          coreSparseCheckout ??= await readBoolConfig('core.sparseCheckout', 'false');
          if (coreSparseCheckout) {
            continue;
          }
        }
        modified.push(entry.filePath);
        continue;
      }
      throw error;
    }

    const algorithm: 'sha1' | 'sha256' = entry.oid.length === 64 ? 'sha256' : 'sha1';

    if (entry.mode === '120000') {
      if (info.isSymbolicLink()) {
        const target = await readlink(fullPath, { encoding: 'buffer' });
        const linkOid = createHash(algorithm)
          .update(`blob ${target.length}\0`)
          .update(target)
          .digest('hex');
        if (linkOid !== entry.oid) {
          modified.push(entry.filePath);
        }
        continue;
      }
      if (info.isFile()) {
        coreSymlinks ??= await readBoolConfig('core.symlinks');
        if (!coreSymlinks) {
          const rawOid = await computeRawGitBlobHash(fullPath, info.size, algorithm);
          if (rawOid !== entry.oid) {
            modified.push(entry.filePath);
          }
          continue;
        }
      }
      modified.push(entry.filePath);
      continue;
    }

    if (!info.isFile()) {
      modified.push(entry.filePath);
      continue;
    }

    if (process.platform !== 'win32') {
      const isExecutable = Boolean(info.mode & 0o100);
      const indexExecutable = entry.mode === '100755';
      if (isExecutable !== indexExecutable) {
        coreFileMode ??= await readBoolConfig('core.fileMode');
        if (coreFileMode) {
          modified.push(entry.filePath);
          continue;
        }
      }
    }

    const rawOid = await computeRawGitBlobHash(fullPath, info.size, algorithm);
    if (rawOid === entry.oid) {
      continue;
    }

    // Re-hash through git so CRLF / .gitattributes text normalization does not false-positive.
    const normalizedOid = (await runGitReadOnly(['hash-object', '--', entry.filePath], worktreePath)).stdout.trim();
    if (!normalizedOid || normalizedOid !== entry.oid) {
      modified.push(entry.filePath);
    }
  }

  return modified;
}

async function countManagedSharedUntrackedSymlinks(
  worktreePath: string,
  untrackedPaths: readonly string[]
): Promise<number> {
  if (untrackedPaths.length === 0) {
    return 0;
  }
  const candidates: string[] = [];
  for (const relPath of untrackedPaths) {
    if (relPath.endsWith('/')) {
      candidates.push(relPath);
      continue;
    }
    try {
      const info = await lstat(join(worktreePath, relPath));
      if (info.isSymbolicLink()) {
        candidates.push(relPath);
      }
    } catch {
      // Ignore vanished path.
    }
  }
  if (candidates.length === 0) {
    return 0;
  }
  const repoRoot = await resolveWorktreeRepoRoot(worktreePath).catch(() => null);
  if (!repoRoot) {
    return 0;
  }
  const managed = await filterManagedSharedSymlinkPaths(repoRoot, worktreePath, candidates);
  return managed.size;
}

/**
 * Uncommitted work in a worktree, combining `git status --porcelain` entries
 * with tracked files modified behind `skip-worktree` or `assume-unchanged`.
 *
 * Checked before tearing a worktree down on request: `git worktree remove
 * --force` discards changes silently, and deleting a task is not consent to
 * throw away edits the operator may not know are there. Throws when the status
 * cannot be read: an unknown answer must stop the removal, not allow it.
 */
export async function worktreeDirtyFileCount(worktreePath: string): Promise<number> {
  const result = await runGitReadOnly(['status', '--porcelain', '-z', '--untracked-files=normal'], worktreePath);
  const { count, paths, untrackedPaths } = parsePorcelainStatus(result.stdout);
  const managedSharedSymlinks = await countManagedSharedUntrackedSymlinks(worktreePath, untrackedPaths);
  const hiddenModified = await findHiddenModifiedTrackedFiles(worktreePath);
  let extraHidden = 0;
  for (const filePath of hiddenModified) {
    if (!paths.has(filePath)) {
      extraHidden += 1;
    }
  }
  return Math.max(0, count - managedSharedSymlinks) + extraHidden;
}

/**
 * The repository a linked worktree belongs to, read off the worktree itself
 * (`--git-common-dir` is the main repo's `.git`). Teardown runs its git
 * commands there rather than in a directory the caller names, so a wrong or
 * hostile path cannot point `worktree remove` / `branch -d` at another repo.
 */
export async function resolveWorktreeRepoRoot(worktreePath: string): Promise<string> {
  const raw = (await runGitReadOnly(['rev-parse', '--git-common-dir'], worktreePath)).stdout.trim();
  if (!raw) {
    throw new Error('Unable to resolve the repository of this worktree.');
  }
  const commonDir = isAbsolute(raw) ? raw : resolve(worktreePath, raw);
  // A bare repository is its own common dir; a normal one keeps it in `.git`.
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type WorktreeHead = {
  /** Checked-out local branch name, or `null` when HEAD is detached. */
  branch: string | null;
  /** Full commit SHA of HEAD in the worktree. */
  headSha: string;
};

/**
 * Read the actual checked-out branch (or detached state) and commit SHA of a
 * linked worktree. Throws when HEAD cannot be resolved to a commit so callers
 * can fail closed instead of guessing from stale task metadata.
 */
export async function readWorktreeHead(worktreePath: string): Promise<WorktreeHead> {
  const headSha = (await runGitReadOnly(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], worktreePath)).stdout.trim();
  if (!headSha) {
    throw new Error('Unable to resolve worktree HEAD commit.');
  }

  let branch: string | null = null;
  try {
    const sym = (await runGitReadOnly(['symbolic-ref', '--quiet', 'HEAD'], worktreePath)).stdout.trim();
    const prefix = 'refs/heads/';
    if (sym.startsWith(prefix)) {
      branch = sym.slice(prefix.length) || null;
    }
  } catch {
    // Exit code 1 means detached HEAD.
    branch = null;
  }

  return { branch, headSha };
}

function headOutcomeMeta(head: WorktreeHead | null): { branch?: string; headSha?: string; detached?: boolean } {
  if (!head) return {};
  return {
    ...(head.branch ? { branch: head.branch } : { detached: true }),
    headSha: head.headSha
  };
}

/**
 * The runner side of the RemoveWorktree RPC.
 *
 * Refuses anything that is not a linked worktree (a mistyped path must not
 * take out a primary checkout), keeps uncommitted work unless `force` is set,
 * and fails closed: if the worktree's state cannot be read, nothing is
 * removed. With `probe` it only reports `dirty`, `clean` (or `unmerged` when
 * `keepUnmerged` is also set).
 */
export async function teardownWorktree(request: RemoveWorktreeRequest): Promise<RemoveWorktreeResponse> {
  const { worktreePath } = request;
  if (!isLinkedGitWorktree(worktreePath)) {
    return { outcome: 'not-a-worktree' };
  }

  let repoRoot: string;
  try {
    repoRoot = await resolveWorktreeRepoRoot(worktreePath);
  } catch (error) {
    return { outcome: 'error', message: errorMessage(error) };
  }

  if (request.probe !== true) {
    try {
      const lockCheck = await waitForGitIndexLockForPaths([worktreePath, repoRoot]);
      if (!lockCheck.ok) {
        return { outcome: 'error', message: lockCheck.message };
      }
    } catch (error) {
      return { outcome: 'error', message: `Failed to check Git index lock: ${errorMessage(error)}` };
    }
  }

  if (request.probe === true || request.force !== true) {
    let changedFiles: number;
    try {
      changedFiles = await worktreeDirtyFileCount(worktreePath);
    } catch (error) {
      return {
        outcome: 'error',
        message: `Could not read the worktree's status, so it was left in place: ${errorMessage(error)}`
      };
    }
    if (changedFiles > 0) {
      if (request.probe === true && request.keepUnmerged !== true) {
        return { outcome: 'dirty', changedFiles };
      }
      const dirtyHead = await readWorktreeHead(worktreePath).catch(() => null);
      return { outcome: 'dirty', changedFiles, ...headOutcomeMeta(dirtyHead) };
    }
  }

  if (request.probe === true && request.keepUnmerged !== true) {
    return { outcome: 'clean' };
  }

  let worktreeHead: WorktreeHead | null = null;
  if (request.keepUnmerged === true) {
    try {
      worktreeHead = await readWorktreeHead(worktreePath);
    } catch (error) {
      return {
        outcome: 'error',
        message: `Could not read the worktree's HEAD, so it was left in place: ${errorMessage(error)}`
      };
    }
    if (!(await isWorktreeHeadSafeToReclaim({
      repoRoot,
      head: worktreeHead,
      originalBranch: request.branch,
      mergedHeadSha: request.mergedHeadSha
    }))) {
      return { outcome: 'unmerged', ...headOutcomeMeta(worktreeHead) };
    }
    if (request.probe === true) {
      return { outcome: 'clean', merged: true, ...headOutcomeMeta(worktreeHead) };
    }
  } else {
    worktreeHead = await readWorktreeHead(worktreePath).catch(() => null);
  }

  const removal = await removeWorktree({
    repoRoot,
    worktreePath,
    force: request.force === true,
    branch: worktreeHead?.branch ?? request.branch
  });
  if (!removal.ok) {
    return { outcome: 'error', message: removal.error };
  }

  if (!request.branch) {
    return { outcome: 'removed', branch: 'skipped' };
  }

  const branch = await cleanupReclaimedBranches({
    repoRoot,
    taskBranch: request.branch,
    checkedOutBranch: worktreeHead?.branch ?? null
  });
  return { outcome: 'removed', branch };
}

/**
 * Whether a branch has moved since it was created.
 *
 * Read off the branch's reflog rather than compared with a base ref: the
 * worktree's branch was cut from whatever its base resolved to at the time,
 * and only the reflog still knows that commit. A branch with no reflog (or an
 * unreadable one) counts as moved — the caller keeps it, which is the safe
 * side of being wrong.
 */
export async function branchHasNewCommits(options: { repoRoot: string; branch: string }): Promise<boolean> {
  try {
    const tip = (await runGitReadOnly(['rev-parse', `refs/heads/${options.branch}`], options.repoRoot)).stdout.trim();
    const log = await runGitReadOnly(['reflog', 'show', '--format=%H', `refs/heads/${options.branch}`], options.repoRoot);
    const entries = log.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    const created = entries.at(-1);
    return !created || created !== tip;
  } catch {
    return true;
  }
}

const RECLAIM_TARGET_REFS = [
  'HEAD',
  'refs/heads/main',
  'refs/heads/master',
  'refs/remotes/origin/HEAD',
  'refs/remotes/origin/main',
  'refs/remotes/origin/master'
] as const;

async function resolveCommitSha(repoRoot: string, ref: string): Promise<string | null> {
  try {
    const sha = (await runGitReadOnly(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], repoRoot)).stdout.trim();
    return sha || null;
  } catch {
    return null;
  }
}

async function resolveTreeSha(repoRoot: string, ref: string): Promise<string | null> {
  try {
    const sha = (await runGitReadOnly(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{tree}`], repoRoot)).stdout.trim();
    return sha || null;
  } catch {
    return null;
  }
}

async function isAncestor(repoRoot: string, ancestorRef: string, descendantRef: string): Promise<boolean> {
  try {
    await runGitReadOnly(['merge-base', '--is-ancestor', ancestorRef, descendantRef], repoRoot);
    return true;
  } catch {
    return false;
  }
}

async function resolveSymbolicRef(repoRoot: string, ref: string): Promise<string | null> {
  try {
    const target = (await runGitReadOnly(['symbolic-ref', '--quiet', ref], repoRoot)).stdout.trim();
    return target || null;
  } catch {
    return null;
  }
}

async function isProtectedDefaultBranch(repoRoot: string, branch: string): Promise<boolean> {
  if (branch === 'main' || branch === 'master') return true;
  const originHead = await resolveSymbolicRef(repoRoot, 'refs/remotes/origin/HEAD');
  const prefix = 'refs/remotes/origin/';
  return originHead !== null && originHead.startsWith(prefix) && originHead.slice(prefix.length) === branch;
}

/**
 * Whether `headSha` is already integrated into `targetRef` using strictly local
 * git data (zero network):
 *  1. Equal to or ancestor of `targetRef` (fast-forward / merge commit), OR
 *  2. Zero-diff against a `targetRef` that has moved past their common base
 *     (squash-merge when `targetRef` matches the worktree tree), OR
 *  3. Every non-merge commit in `targetRef..headSha` has an equivalent patch
 *     already present in `targetRef` via `git cherry` (single-commit squash,
 *     rebase, or cherry-pick even after newer commits landed on `targetRef`).
 */
async function isCommitIntegratedIntoRef(repoRoot: string, headSha: string, targetRef: string): Promise<boolean> {
  const targetSha = await resolveCommitSha(repoRoot, targetRef);
  if (!targetSha) return false;

  if (headSha === targetSha || await isAncestor(repoRoot, headSha, targetSha)) {
    return true;
  }

  let mergeBase: string | null = null;
  try {
    mergeBase = (await runGitReadOnly(['merge-base', targetSha, headSha], repoRoot)).stdout.trim() || null;
  } catch {
    return false;
  }
  if (!mergeBase) return false;

  if (mergeBase !== targetSha) {
    const [headTree, targetTree] = await Promise.all([
      resolveTreeSha(repoRoot, headSha),
      resolveTreeSha(repoRoot, targetSha)
    ]);
    if (headTree && targetTree && headTree === targetTree) {
      return true;
    }
  }

  try {
    const mergeCount = (await runGitReadOnly(['rev-list', '--merges', '--count', `${targetSha}..${headSha}`], repoRoot)).stdout.trim();
    if (mergeCount !== '0') return false;

    const cherry = (await runGitReadOnly(['cherry', targetSha, headSha], repoRoot)).stdout;
    const lines = cherry.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length > 0 && lines.every((line) => line.startsWith('- '))) {
      return true;
    }
  } catch {
    // Treat git cherry failures conservatively as not integrated.
  }

  return false;
}

/**
 * Whether a worktree's actual checked-out `HEAD` can be safely reclaimed under
 * `keepUnmerged`:
 *  1. Still on its original branch (or no original branch recorded) and that
 *     branch has not moved since creation (`!branchHasNewCommits`), OR
 *  2. Current `HEAD` matches or is an ancestor of a forge-confirmed merged PR
 *     `mergedHeadSha`, OR
 *  3. Current `HEAD` is already integrated into a local integration ref
 *     (`HEAD`, `main`, `master`, `origin/HEAD`, `origin/main`, `origin/master`).
 */
export async function isWorktreeHeadSafeToReclaim(options: {
  repoRoot: string;
  head: WorktreeHead;
  originalBranch?: string;
  mergedHeadSha?: string;
}): Promise<boolean> {
  const { repoRoot, head, originalBranch } = options;

  // Only trust reflog-untouched on the original task branch (or when no
  // original branch was tracked). If the session cut a new branch from an
  // unmerged old branch without adding more commits, its reflog has a single
  // entry even though its tip is still unmerged.
  if (head.branch && (!originalBranch || head.branch === originalBranch)) {
    if (!(await branchHasNewCommits({ repoRoot, branch: head.branch }))) {
      return true;
    }
  }

  const mergedSha = options.mergedHeadSha?.trim().toLowerCase();
  if (mergedSha && /^[0-9a-f]{7,40}$/.test(mergedSha)) {
    if (
      head.headSha.toLowerCase().startsWith(mergedSha)
      || await isAncestor(repoRoot, head.headSha, mergedSha)
    ) {
      return true;
    }
  }

  const selfRef = head.branch ? `refs/heads/${head.branch}` : null;
  const repoHeadTarget = selfRef ? await resolveSymbolicRef(repoRoot, 'HEAD') : null;

  for (const targetRef of RECLAIM_TARGET_REFS) {
    if (selfRef && (targetRef === selfRef || (targetRef === 'HEAD' && repoHeadTarget === selfRef))) {
      continue;
    }
    if (await isCommitIntegratedIntoRef(repoRoot, head.headSha, targetRef)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether `branch` can be safely reclaimed under `keepUnmerged`.
 */
export async function isBranchSafeToReclaim(options: {
  repoRoot: string;
  branch: string;
  mergedHeadSha?: string;
}): Promise<boolean> {
  const tip = await resolveCommitSha(options.repoRoot, `refs/heads/${options.branch}`);
  if (!tip) {
    return false;
  }
  return await isWorktreeHeadSafeToReclaim({
    repoRoot: options.repoRoot,
    head: { branch: options.branch, headSha: tip },
    originalBranch: options.branch,
    mergedHeadSha: options.mergedHeadSha
  });
}

export type DeleteBranchOutcome = 'deleted' | 'kept-unmerged' | 'not-found' | 'failed';

async function cleanupReclaimedBranches(options: {
  repoRoot: string;
  taskBranch: string;
  checkedOutBranch: string | null;
}): Promise<DeleteBranchOutcome | 'skipped'> {
  const candidates: string[] = [];
  if (
    options.checkedOutBranch
    && options.checkedOutBranch !== options.taskBranch
    && !(await isProtectedDefaultBranch(options.repoRoot, options.checkedOutBranch))
  ) {
    candidates.push(options.checkedOutBranch);
  }
  if (!(await isProtectedDefaultBranch(options.repoRoot, options.taskBranch))) {
    candidates.push(options.taskBranch);
  }
  if (candidates.length === 0) {
    return 'skipped';
  }

  const outcomes: DeleteBranchOutcome[] = [];
  for (const branch of candidates) {
    outcomes.push(await deleteMergedBranch({ repoRoot: options.repoRoot, branch }));
  }

  if (outcomes.includes('kept-unmerged')) return 'kept-unmerged';
  if (outcomes.includes('failed')) return 'failed';
  if (outcomes.includes('deleted')) return 'deleted';
  return 'not-found';
}

/**
 * Delete a task branch, but only if git considers it fully merged.
 *
 * Uses `-d`, never `-D`. An unmerged branch holds commits that exist nowhere
 * else; dropping a task is a statement about the task, not permission to
 * discard work. Those branches stay, and the caller reports that they did.
 */
export async function deleteMergedBranch(options: {
  repoRoot: string;
  branch: string;
}): Promise<DeleteBranchOutcome> {
  try {
    await runGitReadOnly(['rev-parse', '--verify', `refs/heads/${options.branch}`], options.repoRoot);
  } catch {
    return 'not-found';
  }

  try {
    await runGit(['branch', '-d', options.branch], options.repoRoot);
    return 'deleted';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return /not fully merged/i.test(message) ? 'kept-unmerged' : 'failed';
  }
}

/**
 * Bring a remote-tracking base ref (`origin/main`) up to date before a
 * worktree is cut from it. Bug fix cards start from the public main; their
 * sandbox cannot fetch. Anything that is not `<remote>/<branch>` for a known
 * remote is left alone.
 */
export async function fetchBaseRef(basePath: string, baseRef: string | undefined): Promise<string | null> {
  const match = baseRef ? /^([\w.-]+)\/(.+)$/.exec(baseRef) : null;
  if (!match) return null;
  const [, remote, branch] = match as unknown as [string, string, string];
  try {
    const remotes = (await runGitReadOnly(['remote'], basePath)).stdout.split('\n').map((line) => line.trim());
    if (!remotes.includes(remote)) return null;
    await runGit(['fetch', '--no-tags', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`], basePath);
    return null;
  } catch (error) {
    return `Could not fetch ${baseRef}: ${error instanceof Error ? error.message : String(error)}`;
  }
}
