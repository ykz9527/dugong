import { type ChildProcess, spawn } from 'node:child_process';
import { type Dirent, constants as fsConstants } from 'node:fs';
import {
    copyFile,
    lstat,
    mkdir,
    readdir,
    readFile,
    readlink,
    realpath,
    stat,
    symlink,
    unlink
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isMap, parseAllDocuments } from 'yaml';
import { logger } from '@/ui/logger';
import { sanitizeAgentChildEnv } from '@/utils/sanitizeChildEnv';
import { isValidSecretName, redactSecrets, resolveProjectSecrets } from './secretResolver';

const DUGONG_YAML_FILENAME = 'dugong.yaml';
const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude';

const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_CONFIG_FILE_UTF16_UNITS = 256 * 1024;
const MAX_STRING_FIELD_BYTES = 64 * 1024;
const MAX_STRING_FIELD_UTF16_UNITS = 64 * 1024;
const MAX_SHARED_DIRECTORIES = 100;
const MAX_SECRETS = 100;
const MAX_YAML_ALIAS_COUNT = 100;

const MAX_INCLUDE_LITERAL_PATHS = 1_000;
const MAX_INCLUDE_PATTERN_MATCHES = 10_000;
const MAX_COPY_ENTRIES = 50_000;
const MAX_COPY_BYTES = 2 * 1024 * 1024 * 1024;
const COPY_CONCURRENCY = 8;

const DEFAULT_HOOK_TIMEOUT_MS = 5 * 60 * 1_000;
const HOOK_OUTPUT_TAIL_CHARS = 8_192;
const HOOK_KILL_ESCALATION_MS = 2_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

const POSIX_SHELLS = new Set(['bash', 'sh', 'dash', 'ash', 'zsh', 'ksh']);

type SetupAgentStartupPolicy = 'start-immediately' | 'wait-for-setup';

export type DugongSecretSpec = {
    name: string;
    required: boolean;
    description?: string;
};

export type DugongWorktreeConfig = {
    scripts?: {
        setup?: string;
        archive?: string;
    };
    setupAgentStartupPolicy: SetupAgentStartupPolicy;
    worktree?: {
        sharedDirectories?: string[];
    };
    secrets?: DugongSecretSpec[];
};

type HookExecutionResult = {
    ok: boolean;
    skipped?: boolean;
    timedOut?: boolean;
    exitCode?: number | null;
    signal?: NodeJS.Signals | null;
    stdout?: string;
    stderr?: string;
    error?: string;
};

export type WorktreeSetupResult = {
    sharedDirectories: string[];
    copiedPaths: string[];
    setupPolicy: SetupAgentStartupPolicy;
    setupOutcome: 'skipped' | 'succeeded' | 'failed' | 'started-in-background';
    setupError?: string;
    backgroundSetupPromise?: Promise<HookExecutionResult>;
    cancelBackgroundSetup?: () => void;
};

type WorktreeHookContext = {
    primaryRoot: string;
    worktreePath: string;
    worktreeName: string;
    branch: string;
};

type CopyBudget = {
    remainingEntries: number;
    remainingBytes: number;
};

type IncludeLiteralEntry = {
    readonly path: string;
    readonly dirOnly: boolean;
};

type IncludePatternRule = {
    readonly negated: boolean;
    readonly anchored: boolean;
    readonly dirOnly: boolean;
    readonly regex: RegExp;
    readonly rawPattern: string;
    readonly mentionsNodeModules: boolean;
};

type IncludeCandidate = {
    readonly relPath: string;
    readonly isDir: boolean;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
    const rel = relative(rootPath, candidatePath);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isSameOrWithinRoot(candidatePath: string, rootPath: string): boolean {
    const rel = relative(rootPath, candidatePath);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeSafeRelativePath(rawPath: string): string | null {
    if (rawPath.includes('\0')) {
        return null;
    }
    let normalized = rawPath.replace(/\\/g, '/').trim();
    if (!normalized) {
        return null;
    }
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
        return null;
    }
    while (normalized.startsWith('./')) {
        normalized = normalized.slice(2);
    }
    if (normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    if (!normalized) {
        return null;
    }
    const segments = normalized.split('/');
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..' || seg === '.git') {
            return null;
        }
    }
    return segments.join('/');
}

async function readBoundedTextFile(
    rootDir: string,
    filename: string,
    maxBytes: number,
    maxUtf16Units: number
): Promise<string | null> {
    const targetPath = join(rootDir, filename);
    let linkInfo: Awaited<ReturnType<typeof lstat>>;
    try {
        linkInfo = await lstat(targetPath);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return null;
        }
        logger.warn(`[WORKTREE SETUP] Failed to stat ${targetPath}:`, error);
        return null;
    }

    let realRoot: string;
    let realTarget: string;
    try {
        realRoot = await realpath(rootDir);
        realTarget = await realpath(targetPath);
    } catch (error) {
        logger.warn(`[WORKTREE SETUP] Failed to resolve ${targetPath}:`, error);
        return null;
    }

    if (!isWithinRoot(realTarget, realRoot)) {
        logger.warn(`[WORKTREE SETUP] Rejected ${filename}: resolved path escapes repository root`);
        return null;
    }

    const fileInfo = linkInfo.isSymbolicLink() ? await stat(realTarget) : linkInfo;
    if (!fileInfo.isFile()) {
        logger.warn(`[WORKTREE SETUP] Rejected ${filename}: not a regular file`);
        return null;
    }
    if (fileInfo.size > maxBytes) {
        logger.warn(`[WORKTREE SETUP] Rejected ${filename}: file exceeds ${maxBytes} bytes (${fileInfo.size})`);
        return null;
    }

    let rawBuffer: Buffer;
    try {
        rawBuffer = await readFile(realTarget);
    } catch (error) {
        logger.warn(`[WORKTREE SETUP] Failed to read ${targetPath}:`, error);
        return null;
    }

    if (rawBuffer.byteLength > maxBytes) {
        logger.warn(`[WORKTREE SETUP] Rejected ${filename}: content exceeds ${maxBytes} bytes`);
        return null;
    }

    const text = rawBuffer.toString('utf8');
    if (text.length > maxUtf16Units || Buffer.byteLength(text, 'utf8') > maxBytes) {
        logger.warn(`[WORKTREE SETUP] Rejected ${filename}: decoded content exceeds size limit`);
        return null;
    }

    return text;
}

function readBoundedStringField(value: unknown, fieldName: string): string | undefined {
    if (typeof value !== 'string') {
        if (value !== undefined) {
            logger.warn(`[WORKTREE SETUP] Ignoring non-string ${DUGONG_YAML_FILENAME} field: ${fieldName}`);
        }
        return undefined;
    }
    if (value.length > MAX_STRING_FIELD_UTF16_UNITS || Buffer.byteLength(value, 'utf8') > MAX_STRING_FIELD_BYTES) {
        logger.warn(`[WORKTREE SETUP] Ignoring oversized ${DUGONG_YAML_FILENAME} field: ${fieldName}`);
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function parseSharedDirectories(rawList: unknown): string[] | undefined {
    if (rawList === undefined) {
        return undefined;
    }
    if (!Array.isArray(rawList)) {
        logger.warn(`[WORKTREE SETUP] Ignoring non-array worktree.sharedDirectories in ${DUGONG_YAML_FILENAME}`);
        return undefined;
    }
    const capped = rawList.slice(0, MAX_SHARED_DIRECTORIES);
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (let i = 0; i < capped.length; i += 1) {
        const entry = readBoundedStringField(capped[i], `worktree.sharedDirectories[${i}]`);
        if (!entry) {
            continue;
        }
        const safePath = normalizeSafeRelativePath(entry);
        if (!safePath) {
            logger.warn(`[WORKTREE SETUP] Skipping invalid shared directory path: ${entry}`);
            continue;
        }
        if (!seen.has(safePath)) {
            seen.add(safePath);
            normalized.push(safePath);
        }
    }
    return normalized.length > 0 ? normalized : undefined;
}

function parseScriptsSection(rawScripts: unknown): DugongWorktreeConfig['scripts'] {
    if (rawScripts === undefined) {
        return undefined;
    }
    if (!isPlainRecord(rawScripts)) {
        logger.warn(`[WORKTREE SETUP] Ignoring non-mapping scripts section in ${DUGONG_YAML_FILENAME}`);
        return undefined;
    }
    const setup = readBoundedStringField(rawScripts.setup, 'scripts.setup');
    const archive = readBoundedStringField(rawScripts.archive, 'scripts.archive');
    if (!setup && !archive) {
        return undefined;
    }
    return {
        ...(setup ? { setup } : {}),
        ...(archive ? { archive } : {})
    };
}

function parseStartupPolicy(rawPolicy: unknown): SetupAgentStartupPolicy {
    if (rawPolicy === undefined) {
        return 'start-immediately';
    }
    const value = readBoundedStringField(rawPolicy, 'setupAgentStartupPolicy');
    if (value === 'start-immediately' || value === 'wait-for-setup') {
        return value;
    }
    logger.warn(`[WORKTREE SETUP] Ignoring invalid setupAgentStartupPolicy in ${DUGONG_YAML_FILENAME}`);
    return 'start-immediately';
}

function parseSecretSpecEntry(rawEntry: unknown, index: number): DugongSecretSpec | null {
    if (typeof rawEntry === 'string') {
        const name = readBoundedStringField(rawEntry, `secrets[${index}]`);
        if (!name) {
            return null;
        }
        if (!isValidSecretName(name)) {
            logger.warn(`[WORKTREE SETUP] Skipping invalid secret name in ${DUGONG_YAML_FILENAME} secrets[${index}]`);
            return null;
        }
        return { name, required: true };
    }

    if (!isPlainRecord(rawEntry)) {
        logger.warn(`[WORKTREE SETUP] Ignoring invalid secret entry in ${DUGONG_YAML_FILENAME} secrets[${index}]`);
        return null;
    }

    if (Object.prototype.hasOwnProperty.call(rawEntry, 'value')) {
        logger.warn(
            `[WORKTREE SETUP] Ignoring forbidden "value" field in ${DUGONG_YAML_FILENAME} secrets[${index}]: 密钥值仅在本机绑定，禁止写入 dugong.yaml`
        );
    }

    const name = readBoundedStringField(rawEntry.name, `secrets[${index}].name`);
    if (!name || !isValidSecretName(name)) {
        logger.warn(`[WORKTREE SETUP] Skipping invalid secret entry in ${DUGONG_YAML_FILENAME} secrets[${index}]`);
        return null;
    }

    let required = true;
    if (rawEntry.required !== undefined) {
        if (typeof rawEntry.required === 'boolean') {
            required = rawEntry.required;
        } else {
            logger.warn(`[WORKTREE SETUP] Ignoring non-boolean secrets[${index}].required in ${DUGONG_YAML_FILENAME}`);
        }
    }

    const description = rawEntry.description !== undefined
        ? readBoundedStringField(rawEntry.description, `secrets[${index}].description`)
        : undefined;

    return {
        name,
        required,
        ...(description ? { description } : {})
    };
}

function parseSecretsSection(rawSecrets: unknown): DugongSecretSpec[] | undefined {
    if (rawSecrets === undefined) {
        return undefined;
    }
    if (!Array.isArray(rawSecrets)) {
        logger.warn(`[WORKTREE SETUP] Ignoring non-array secrets section in ${DUGONG_YAML_FILENAME}`);
        return undefined;
    }
    if (rawSecrets.length > MAX_SECRETS) {
        logger.warn(
            `[WORKTREE SETUP] Truncating secrets section in ${DUGONG_YAML_FILENAME} to first ${MAX_SECRETS} entries`
        );
    }
    const capped = rawSecrets.slice(0, MAX_SECRETS);
    const seen = new Set<string>();
    const specs: DugongSecretSpec[] = [];
    for (let i = 0; i < capped.length; i += 1) {
        const entry = parseSecretSpecEntry(capped[i], i);
        if (!entry || seen.has(entry.name)) {
            continue;
        }
        seen.add(entry.name);
        specs.push(entry);
    }
    return specs.length > 0 ? specs : undefined;
}

function parseDugongConfigContent(content: string, sourceLabel: string): DugongWorktreeConfig | null {
    if (content.length > MAX_CONFIG_FILE_UTF16_UNITS || Buffer.byteLength(content, 'utf8') > MAX_CONFIG_FILE_BYTES) {
        logger.warn(`[WORKTREE SETUP] Rejected ${sourceLabel}: content exceeds 256 KiB limit`);
        return null;
    }

    const docs = parseAllDocuments(content, { uniqueKeys: true, logLevel: 'silent' });
    if (docs.length === 0) {
        return null;
    }
    if (docs.length > 1) {
        logger.warn(`[WORKTREE SETUP] Rejected ${sourceLabel}: multiple YAML documents are not allowed`);
        return null;
    }

    const doc = docs[0];
    if (doc.errors.length > 0) {
        logger.warn(`[WORKTREE SETUP] Rejected ${sourceLabel}: ${doc.errors[0].message}`);
        return null;
    }
    if (doc.contents === null) {
        return null;
    }
    if (!isMap(doc.contents)) {
        logger.warn(`[WORKTREE SETUP] Rejected ${sourceLabel}: root document must be a YAML mapping`);
        return null;
    }

    let raw: unknown;
    try {
        raw = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[WORKTREE SETUP] Rejected ${sourceLabel}: ${message}`);
        return null;
    }

    if (!isPlainRecord(raw)) {
        logger.warn(`[WORKTREE SETUP] Rejected ${sourceLabel}: root document must resolve to a plain object`);
        return null;
    }

    const scripts = parseScriptsSection(raw.scripts);
    const setupAgentStartupPolicy = parseStartupPolicy(raw.setupAgentStartupPolicy);
    let sharedDirectories: string[] | undefined;
    if (raw.worktree !== undefined) {
        if (isPlainRecord(raw.worktree)) {
            sharedDirectories = parseSharedDirectories(raw.worktree.sharedDirectories);
        } else {
            logger.warn(`[WORKTREE SETUP] Ignoring non-mapping worktree section in ${DUGONG_YAML_FILENAME}`);
        }
    }
    const secrets = parseSecretsSection(raw.secrets);

    return {
        ...(scripts ? { scripts } : {}),
        setupAgentStartupPolicy,
        ...(sharedDirectories ? { worktree: { sharedDirectories } } : {}),
        ...(secrets ? { secrets } : {})
    };
}

export async function loadDugongConfig(directory: string): Promise<DugongWorktreeConfig | null> {
    const content = await readBoundedTextFile(
        directory,
        DUGONG_YAML_FILENAME,
        MAX_CONFIG_FILE_BYTES,
        MAX_CONFIG_FILE_UTF16_UNITS
    );
    if (content === null) {
        return null;
    }
    return parseDugongConfigContent(content, join(directory, DUGONG_YAML_FILENAME));
}

async function runGitReadOnlyWithInput(
    args: readonly string[],
    cwd: string,
    stdin?: string
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const fullArgs = args[0] === '--no-optional-locks' ? [...args] : ['--no-optional-locks', ...args];
    return await new Promise((resolvePromise) => {
        const child = spawn('git', fullArgs, {
            cwd,
            stdio: ['pipe', 'pipe', 'pipe']
        });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;

        const finish = (exitCode: number) => {
            if (settled) {
                return;
            }
            settled = true;
            resolvePromise({
                exitCode,
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: Buffer.concat(stderrChunks).toString('utf8')
            });
        };

        child.stdout.on('data', (chunk: Buffer) => {
            if (stdoutBytes < GIT_MAX_BUFFER) {
                const slice = chunk.subarray(0, GIT_MAX_BUFFER - stdoutBytes);
                stdoutChunks.push(slice);
                stdoutBytes += slice.length;
            }
        });
        child.stderr.on('data', (chunk: Buffer) => {
            if (stderrBytes < GIT_MAX_BUFFER) {
                const slice = chunk.subarray(0, GIT_MAX_BUFFER - stderrBytes);
                stderrChunks.push(slice);
                stderrBytes += slice.length;
            }
        });
        child.on('error', () => finish(-1));
        child.on('close', (code) => finish(code ?? -1));

        child.stdin.on('error', () => {
            // Ignore EPIPE when git exits early.
        });
        if (stdin !== undefined) {
            child.stdin.end(stdin, 'utf8');
        } else {
            child.stdin.end();
        }
    });
}

async function filterGitIgnoredPaths(primaryRoot: string, relPaths: readonly string[]): Promise<Set<string>> {
    if (relPaths.length === 0) {
        return new Set();
    }
    const stdin = `${relPaths.join('\0')}\0`;
    const result = await runGitReadOnlyWithInput(['check-ignore', '-z', '--stdin'], primaryRoot, stdin);
    if (result.exitCode === 1) {
        return new Set();
    }
    if (result.exitCode !== 0) {
        logger.warn(`[WORKTREE SETUP] git check-ignore failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
        return new Set();
    }
    const ignored = new Set<string>();
    for (const raw of result.stdout.split('\0')) {
        if (raw.length > 0) {
            ignored.add(raw);
        }
    }
    return ignored;
}

async function listGitIgnoredEntries(primaryRoot: string): Promise<{ files: string[]; dirs: string[] }> {
    const result = await runGitReadOnlyWithInput(
        ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
        primaryRoot
    );
    if (result.exitCode !== 0 || !result.stdout) {
        return { files: [], dirs: [] };
    }
    const files: string[] = [];
    const dirs: string[] = [];
    for (const entry of result.stdout.split('\0')) {
        if (!entry) {
            continue;
        }
        if (entry.endsWith('/')) {
            const safeDir = normalizeSafeRelativePath(entry);
            if (safeDir) {
                dirs.push(safeDir);
            }
        } else {
            const safeFile = normalizeSafeRelativePath(entry);
            if (safeFile) {
                files.push(safeFile);
            }
        }
    }
    return { files, dirs };
}

function escapeRegexChar(ch: string): string {
    return /[\\^$.|+()[\]{}]/.test(ch) ? `\\${ch}` : ch;
}

function compileGlobPattern(pattern: string, anchored: boolean): RegExp {
    let regexStr = anchored ? '^' : '^(?:.+/)?';
    let index = 0;
    while (index < pattern.length) {
        const ch = pattern[index];
        if (ch === '*') {
            if (pattern[index + 1] === '*') {
                if (pattern[index + 2] === '/') {
                    regexStr += '(?:.+/)?';
                    index += 3;
                    continue;
                }
                regexStr += '.*';
                index += 2;
                continue;
            }
            regexStr += '[^/]*';
            index += 1;
            continue;
        }
        if (ch === '?') {
            regexStr += '[^/]';
            index += 1;
            continue;
        }
        if (ch === '[') {
            const closeIdx = pattern.indexOf(']', index + 1);
            if (closeIdx > index + 1 && !pattern.slice(index + 1, closeIdx).includes('/')) {
                let body = pattern.slice(index + 1, closeIdx);
                if (body.startsWith('!')) {
                    body = `^${body.slice(1)}`;
                }
                regexStr += `[${body}]`;
                index = closeIdx + 1;
                continue;
            }
            regexStr += '\\[';
            index += 1;
            continue;
        }
        regexStr += escapeRegexChar(ch);
        index += 1;
    }
    regexStr += '$';
    return new RegExp(regexStr);
}

function parseIncludePatternRule(rawLine: string): IncludePatternRule | null {
    if (rawLine.includes('\0')) {
        return null;
    }
    let text = rawLine.replace(/\\/g, '/').trim();
    const negated = text.startsWith('!');
    if (negated) {
        text = text.slice(1);
    }
    if (!text || /^[a-zA-Z]:/.test(text)) {
        return null;
    }

    let anchored = false;
    if (text.startsWith('/')) {
        anchored = true;
        text = text.slice(1);
    } else if (text.startsWith('./')) {
        anchored = true;
        while (text.startsWith('./')) {
            text = text.slice(2);
        }
    }

    let dirOnly = false;
    if (text.endsWith('/')) {
        dirOnly = true;
        text = text.slice(0, -1);
    }
    if (!text) {
        return null;
    }

    const segments = text.split('/');
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..' || seg === '.git') {
            return null;
        }
    }
    if (segments.length > 1) {
        anchored = true;
    }

    return {
        negated,
        anchored,
        dirOnly,
        regex: compileGlobPattern(text, anchored),
        rawPattern: text,
        mentionsNodeModules: segments.includes('node_modules')
    };
}

function parseWorktreeIncludeContent(content: string): {
    literals: IncludeLiteralEntry[];
    patterns: IncludePatternRule[];
} {
    const literals: IncludeLiteralEntry[] = [];
    const seenLiterals = new Set<string>();
    const patterns: IncludePatternRule[] = [];

    for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }
        const isPattern = trimmed.startsWith('!') || /[*?[\]]/.test(trimmed);
        if (isPattern) {
            const rule = parseIncludePatternRule(trimmed);
            if (rule) {
                patterns.push(rule);
            } else {
                logger.warn(`[WORKTREE SETUP] Skipping invalid ${WORKTREE_INCLUDE_FILENAME} pattern: ${trimmed}`);
            }
            continue;
        }
        if (literals.length >= MAX_INCLUDE_LITERAL_PATHS) {
            continue;
        }
        const dirOnly = trimmed.endsWith('/') || trimmed.endsWith('\\');
        const safePath = normalizeSafeRelativePath(trimmed);
        if (!safePath) {
            logger.warn(`[WORKTREE SETUP] Skipping invalid ${WORKTREE_INCLUDE_FILENAME} path: ${trimmed}`);
            continue;
        }
        if (!seenLiterals.has(safePath)) {
            seenLiterals.add(safePath);
            literals.push({ path: safePath, dirOnly });
        }
    }

    return { literals, patterns };
}

async function hasNestedGitMarker(dirAbsPath: string): Promise<boolean> {
    try {
        await lstat(join(dirAbsPath, '.git'));
        return true;
    } catch {
        return false;
    }
}

async function walkIgnoredDirectory(
    realPrimaryRoot: string,
    dirRel: string,
    budget: { remaining: number },
    includeNodeModules: boolean,
    out: IncludeCandidate[]
): Promise<void> {
    if (budget.remaining <= 0) {
        return;
    }
    const dirSegments = dirRel.split('/');
    if (dirSegments.includes('.git') || (!includeNodeModules && dirSegments.includes('node_modules'))) {
        return;
    }
    const dirAbs = resolve(realPrimaryRoot, dirRel);
    if (!isWithinRoot(dirAbs, realPrimaryRoot)) {
        return;
    }
    let dirReal: string;
    try {
        const linkInfo = await lstat(dirAbs);
        if (linkInfo.isSymbolicLink() || !linkInfo.isDirectory()) {
            return;
        }
        dirReal = await realpath(dirAbs);
    } catch {
        return;
    }
    if (!isWithinRoot(dirReal, realPrimaryRoot)) {
        return;
    }
    if (await hasNestedGitMarker(dirReal)) {
        return;
    }

    let entries: Dirent[];
    try {
        entries = await readdir(dirReal, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        if (budget.remaining <= 0) {
            return;
        }
        if (entry.name === '.git' || (!includeNodeModules && entry.name === 'node_modules')) {
            continue;
        }
        const childRel = `${dirRel}/${entry.name}`;
        budget.remaining -= 1;
        if (entry.isDirectory()) {
            out.push({ relPath: childRel, isDir: true });
            await walkIgnoredDirectory(realPrimaryRoot, childRel, budget, includeNodeModules, out);
        } else {
            out.push({ relPath: childRel, isDir: false });
        }
    }
}

function canPatternDescendIntoDir(dirRel: string, rule: IncludePatternRule): boolean {
    if (!rule.anchored) {
        return true;
    }
    const firstSeg = rule.rawPattern.split('/')[0];
    if (!firstSeg || /[*?[\]]/.test(firstSeg)) {
        return true;
    }
    return dirRel.split('/')[0] === firstSeg;
}

async function collectPatternCandidates(
    primaryRoot: string,
    realPrimaryRoot: string,
    patterns: readonly IncludePatternRule[]
): Promise<IncludeCandidate[]> {
    const positivePatterns = patterns.filter((rule) => !rule.negated);
    if (positivePatterns.length === 0) {
        return [];
    }

    const { files, dirs } = await listGitIgnoredEntries(primaryRoot);
    const candidates: IncludeCandidate[] = [];
    const seen = new Set<string>();
    const addCandidate = (candidate: IncludeCandidate) => {
        if (!seen.has(candidate.relPath)) {
            seen.add(candidate.relPath);
            candidates.push(candidate);
        }
    };

    for (const fileRel of files) {
        addCandidate({ relPath: fileRel, isDir: false });
    }

    const includeNodeModules = positivePatterns.some((rule) => rule.mentionsNodeModules);
    const walkBudget = { remaining: MAX_INCLUDE_PATTERN_MATCHES };

    for (const dirRel of dirs) {
        const dirAbs = resolve(realPrimaryRoot, dirRel);
        if (await hasNestedGitMarker(dirAbs)) {
            continue;
        }
        addCandidate({ relPath: dirRel, isDir: true });
        if (!positivePatterns.some((rule) => canPatternDescendIntoDir(dirRel, rule))) {
            continue;
        }
        const descended: IncludeCandidate[] = [];
        await walkIgnoredDirectory(realPrimaryRoot, dirRel, walkBudget, includeNodeModules, descended);
        for (const item of descended) {
            addCandidate(item);
        }
    }

    return candidates;
}

function evaluatePatternMatches(
    candidates: readonly IncludeCandidate[],
    patterns: readonly IncludePatternRule[]
): string[] {
    const matchedDirs = new Set<string>();
    const matchedPaths: string[] = [];

    for (const candidate of candidates) {
        let matched = false;
        for (const rule of patterns) {
            if (rule.dirOnly && !candidate.isDir) {
                continue;
            }
            if (rule.regex.test(candidate.relPath)) {
                matched = !rule.negated;
            }
        }
        if (matched) {
            if (candidate.isDir) {
                matchedDirs.add(candidate.relPath);
            }
            matchedPaths.push(candidate.relPath);
            if (matchedPaths.length >= MAX_INCLUDE_PATTERN_MATCHES) {
                break;
            }
        }
    }

    if (matchedDirs.size === 0) {
        return matchedPaths;
    }

    return matchedPaths.filter((relPath) => {
        const segments = relPath.split('/');
        for (let depth = 1; depth < segments.length; depth += 1) {
            if (matchedDirs.has(segments.slice(0, depth).join('/'))) {
                return false;
            }
        }
        return true;
    });
}

async function ensureSafeDestinationParent(realWorktreeRoot: string, relPath: string): Promise<string | null> {
    const segments = relPath.split('/');
    let current = realWorktreeRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
        const next = join(current, segments[i]);
        try {
            const info = await lstat(next);
            if (info.isSymbolicLink() || !info.isDirectory()) {
                return null;
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                return null;
            }
            try {
                await mkdir(next);
            } catch (mkdirError) {
                if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
                    return null;
                }
                const existing = await lstat(next);
                if (existing.isSymbolicLink() || !existing.isDirectory()) {
                    return null;
                }
            }
        }
        current = next;
    }
    try {
        const realParent = await realpath(current);
        return isSameOrWithinRoot(realParent, realWorktreeRoot) ? realParent : null;
    } catch {
        return null;
    }
}

async function pathExistsLstat(targetPath: string): Promise<boolean> {
    try {
        await lstat(targetPath);
        return true;
    } catch {
        return false;
    }
}

async function copyFileSafely(
    realSrcFile: string,
    dstPath: string,
    fileSize: number,
    budget: CopyBudget
): Promise<boolean> {
    if (budget.remainingEntries <= 0 || budget.remainingBytes < fileSize) {
        logger.warn(`[WORKTREE SETUP] Skipping copy due to copy budget limit: ${dstPath}`);
        return false;
    }
    budget.remainingEntries -= 1;
    budget.remainingBytes -= fileSize;
    try {
        await copyFile(realSrcFile, dstPath, fsConstants.COPYFILE_EXCL);
        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
            return false;
        }
        logger.warn(`[WORKTREE SETUP] Failed to copy file to ${dstPath}:`, error);
        return false;
    }
}

async function copyDirectoryEntry(
    realPrimaryRoot: string,
    realWorktreeRoot: string,
    childSrc: string,
    childDst: string,
    budget: CopyBudget
): Promise<void> {
    if (budget.remainingEntries <= 0 || await pathExistsLstat(childDst)) {
        return;
    }
    let linkInfo: Awaited<ReturnType<typeof lstat>>;
    try {
        linkInfo = await lstat(childSrc);
    } catch {
        return;
    }

    if (linkInfo.isSymbolicLink()) {
        let realTarget: string;
        try {
            realTarget = await realpath(childSrc);
        } catch {
            logger.warn(`[WORKTREE SETUP] Skipping broken symlink inside copied directory: ${childSrc}`);
            return;
        }
        if (!isWithinRoot(realTarget, realPrimaryRoot)) {
            logger.warn(`[WORKTREE SETUP] Blocked symlink escape inside copied directory: ${childSrc}`);
            return;
        }
        const rawTarget = await readlink(childSrc);
        if (!isAbsolute(rawTarget)) {
            const resolvedInWorktree = resolve(dirname(childDst), rawTarget);
            if (isWithinRoot(resolvedInWorktree, realWorktreeRoot)) {
                budget.remainingEntries -= 1;
                await symlink(rawTarget, childDst).catch(() => undefined);
                return;
            }
        }
        const targetStat = await stat(realTarget).catch(() => null);
        if (targetStat?.isFile()) {
            await copyFileSafely(realTarget, childDst, targetStat.size, budget);
        }
        return;
    }

    if (linkInfo.isFile()) {
        await copyFileSafely(childSrc, childDst, linkInfo.size, budget);
        return;
    }

    if (linkInfo.isDirectory()) {
        await copyDirectorySafely(realPrimaryRoot, realWorktreeRoot, childSrc, childDst, budget);
    }
}

async function copyDirectorySafely(
    realPrimaryRoot: string,
    realWorktreeRoot: string,
    srcDir: string,
    dstDir: string,
    budget: CopyBudget
): Promise<boolean> {
    if (budget.remainingEntries <= 0) {
        return false;
    }
    let realSrcDir: string;
    try {
        realSrcDir = await realpath(srcDir);
    } catch {
        return false;
    }
    if (!isWithinRoot(realSrcDir, realPrimaryRoot)) {
        logger.warn(`[WORKTREE SETUP] Blocked directory copy escaping primary root: ${srcDir}`);
        return false;
    }

    budget.remainingEntries -= 1;
    try {
        await mkdir(dstDir);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
        }
        logger.warn(`[WORKTREE SETUP] Failed to create directory ${dstDir}:`, error);
        return false;
    }

    let entries: Dirent[];
    try {
        entries = await readdir(realSrcDir, { withFileTypes: true });
    } catch {
        return true;
    }

    for (const entry of entries) {
        if (entry.name === '.git') {
            continue;
        }
        await copyDirectoryEntry(
            realPrimaryRoot,
            realWorktreeRoot,
            join(realSrcDir, entry.name),
            join(dstDir, entry.name),
            budget
        );
    }
    return true;
}

async function copyIncludeEntry(
    realPrimaryRoot: string,
    realWorktreeRoot: string,
    relPath: string,
    dirOnly: boolean,
    budget: CopyBudget
): Promise<boolean> {
    const srcPath = resolve(realPrimaryRoot, relPath);
    const dstPath = resolve(realWorktreeRoot, relPath);
    if (!isWithinRoot(srcPath, realPrimaryRoot) || !isWithinRoot(dstPath, realWorktreeRoot)) {
        return false;
    }
    if (await pathExistsLstat(dstPath)) {
        return false;
    }

    let realSrc: string;
    try {
        await lstat(srcPath);
        realSrc = await realpath(srcPath);
    } catch {
        return false;
    }
    if (!isWithinRoot(realSrc, realPrimaryRoot)) {
        logger.warn(`[WORKTREE SETUP] Blocked symlink escape for include path: ${relPath}`);
        return false;
    }

    let srcStat: Awaited<ReturnType<typeof stat>>;
    try {
        srcStat = await stat(realSrc);
    } catch {
        return false;
    }
    if (dirOnly && !srcStat.isDirectory()) {
        return false;
    }
    if (!srcStat.isFile() && !srcStat.isDirectory()) {
        return false;
    }

    const safeParent = await ensureSafeDestinationParent(realWorktreeRoot, relPath);
    if (!safeParent) {
        logger.warn(`[WORKTREE SETUP] Blocked unsafe destination parent for include path: ${relPath}`);
        return false;
    }

    if (srcStat.isFile()) {
        return await copyFileSafely(realSrc, dstPath, srcStat.size, budget);
    }
    return await copyDirectorySafely(realPrimaryRoot, realWorktreeRoot, realSrc, dstPath, budget);
}

async function runWithConcurrency<T>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T) => Promise<void>
): Promise<void> {
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, items.length);
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < workerCount; i += 1) {
        workers.push(
            (async () => {
                while (nextIndex < items.length) {
                    const current = items[nextIndex];
                    nextIndex += 1;
                    await worker(current);
                }
            })()
        );
    }
    await Promise.all(workers);
}

function pruneRedundantDescendants<T extends { readonly relPath: string }>(entries: readonly T[]): T[] {
    const pathSet = new Set(entries.map((entry) => entry.relPath));
    return entries.filter((entry) => {
        const segments = entry.relPath.split('/');
        for (let depth = 1; depth < segments.length; depth += 1) {
            if (pathSet.has(segments.slice(0, depth).join('/'))) {
                return false;
            }
        }
        return true;
    });
}

async function applyWorktreeInclude(primaryRoot: string, worktreeRoot: string): Promise<string[]> {
    const content = await readBoundedTextFile(
        primaryRoot,
        WORKTREE_INCLUDE_FILENAME,
        MAX_CONFIG_FILE_BYTES,
        MAX_CONFIG_FILE_UTF16_UNITS
    );
    if (content === null) {
        return [];
    }

    const { literals, patterns } = parseWorktreeIncludeContent(content);
    if (literals.length === 0 && patterns.length === 0) {
        return [];
    }

    let realPrimaryRoot: string;
    let realWorktreeRoot: string;
    try {
        realPrimaryRoot = await realpath(primaryRoot);
        realWorktreeRoot = await realpath(worktreeRoot);
    } catch (error) {
        logger.warn('[WORKTREE SETUP] Failed to resolve roots for .worktreeinclude:', error);
        return [];
    }

    const entryMap = new Map<string, boolean>();
    for (const literal of literals) {
        entryMap.set(literal.path, literal.dirOnly);
    }

    if (patterns.length > 0) {
        const candidates = await collectPatternCandidates(primaryRoot, realPrimaryRoot, patterns);
        const matched = evaluatePatternMatches(candidates, patterns);
        for (const relPath of matched) {
            if (!entryMap.has(relPath)) {
                entryMap.set(relPath, false);
            }
        }
    }

    const candidatePaths = [...entryMap.keys()];
    if (candidatePaths.length === 0) {
        return [];
    }

    const ignoredPaths = await filterGitIgnoredPaths(primaryRoot, candidatePaths);
    const toCopy = pruneRedundantDescendants(
        candidatePaths
            .filter((relPath) => ignoredPaths.has(relPath))
            .map((relPath) => ({ relPath, dirOnly: entryMap.get(relPath) === true }))
    );

    if (toCopy.length === 0) {
        return [];
    }

    const budget: CopyBudget = {
        remainingEntries: MAX_COPY_ENTRIES,
        remainingBytes: MAX_COPY_BYTES
    };
    const copied: string[] = [];

    await runWithConcurrency(toCopy, COPY_CONCURRENCY, async ({ relPath, dirOnly }) => {
        const didCopy = await copyIncludeEntry(realPrimaryRoot, realWorktreeRoot, relPath, dirOnly, budget);
        if (didCopy) {
            copied.push(relPath);
        }
    });

    return copied.sort();
}

async function resolveExistingPrimaryDirectory(
    realPrimaryRoot: string,
    relPath: string
): Promise<string | null> {
    const srcPath = resolve(realPrimaryRoot, relPath);
    if (!isWithinRoot(srcPath, realPrimaryRoot)) {
        return null;
    }
    let realSrc: string;
    try {
        await lstat(srcPath);
        realSrc = await realpath(srcPath);
    } catch {
        return null;
    }
    if (!isWithinRoot(realSrc, realPrimaryRoot)) {
        logger.warn(`[WORKTREE SETUP] Blocked symlink escape for shared directory: ${relPath}`);
        return null;
    }
    try {
        const info = await stat(realSrc);
        return info.isDirectory() ? realSrc : null;
    } catch {
        return null;
    }
}

async function linkSharedDirectories(
    primaryRoot: string,
    worktreeRoot: string,
    sharedDirectories: readonly string[]
): Promise<string[]> {
    if (sharedDirectories.length === 0) {
        return [];
    }

    let realPrimaryRoot: string;
    let realWorktreeRoot: string;
    try {
        realPrimaryRoot = await realpath(primaryRoot);
        realWorktreeRoot = await realpath(worktreeRoot);
    } catch (error) {
        logger.warn('[WORKTREE SETUP] Failed to resolve roots for sharedDirectories:', error);
        return [];
    }

    const existingDirs = new Map<string, string>();
    for (const rawRel of sharedDirectories) {
        const safeRel = normalizeSafeRelativePath(rawRel);
        if (!safeRel || existingDirs.has(safeRel)) {
            continue;
        }
        const realSrc = await resolveExistingPrimaryDirectory(realPrimaryRoot, safeRel);
        if (realSrc) {
            existingDirs.set(safeRel, realSrc);
        }
    }

    if (existingDirs.size === 0) {
        return [];
    }

    const ignoredPaths = await filterGitIgnoredPaths(primaryRoot, [...existingDirs.keys()]);
    const ordered = [...existingDirs.keys()]
        .filter((relPath) => ignoredPaths.has(relPath))
        .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));

    const linked: string[] = [];
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    for (const relPath of ordered) {
        const realSrc = existingDirs.get(relPath);
        if (!realSrc) {
            continue;
        }
        const dstPath = resolve(realWorktreeRoot, relPath);
        if (!isWithinRoot(dstPath, realWorktreeRoot)) {
            continue;
        }
        const safeParent = await ensureSafeDestinationParent(realWorktreeRoot, relPath);
        if (!safeParent) {
            continue;
        }
        if (await pathExistsLstat(dstPath)) {
            continue;
        }
        try {
            await symlink(realSrc, dstPath, linkType);
            linked.push(relPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                logger.warn(`[WORKTREE SETUP] Failed to symlink shared directory ${relPath}:`, error);
            }
        }
    }

    return linked;
}

async function isManagedSharedSymlink(
    realPrimaryRoot: string,
    realWorktreeRoot: string,
    relPath: string
): Promise<boolean> {
    const safeRel = normalizeSafeRelativePath(relPath);
    if (!safeRel) {
        return false;
    }
    const dstPath = resolve(realWorktreeRoot, safeRel);
    if (!isWithinRoot(dstPath, realWorktreeRoot)) {
        return false;
    }

    let realParent: string;
    try {
        realParent = await realpath(dirname(dstPath));
    } catch {
        return false;
    }
    if (!isSameOrWithinRoot(realParent, realWorktreeRoot)) {
        return false;
    }

    let linkInfo: Awaited<ReturnType<typeof lstat>>;
    try {
        linkInfo = await lstat(dstPath);
    } catch {
        return false;
    }
    if (!linkInfo.isSymbolicLink()) {
        return false;
    }

    try {
        const rawTarget = await readlink(dstPath);
        const resolvedTarget = resolve(realParent, rawTarget);
        if (isWithinRoot(resolvedTarget, realPrimaryRoot)) {
            return true;
        }
        const realTarget = await realpath(dstPath).catch(() => null);
        return realTarget !== null && isWithinRoot(realTarget, realPrimaryRoot);
    } catch {
        return false;
    }
}

export async function unlinkSharedDirectorySymlinks(
    primaryRoot: string,
    worktreeRoot: string,
    primaryConfig?: DugongWorktreeConfig | null
): Promise<string[]> {
    const config = primaryConfig === undefined ? await loadDugongConfig(primaryRoot) : primaryConfig;
    const sharedDirectories = config?.worktree?.sharedDirectories;
    if (!sharedDirectories || sharedDirectories.length === 0) {
        return [];
    }

    let realPrimaryRoot: string;
    let realWorktreeRoot: string;
    try {
        realPrimaryRoot = await realpath(primaryRoot);
        realWorktreeRoot = await realpath(worktreeRoot);
    } catch {
        return [];
    }

    const deepestFirst = [...sharedDirectories].sort(
        (a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b)
    );
    const unlinked: string[] = [];

    for (const relPath of deepestFirst) {
        if (!(await isManagedSharedSymlink(realPrimaryRoot, realWorktreeRoot, relPath))) {
            continue;
        }
        const dstPath = resolve(realWorktreeRoot, relPath);
        try {
            await unlink(dstPath);
            unlinked.push(relPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.warn(`[WORKTREE SETUP] Failed to unlink shared directory symlink ${relPath}:`, error);
            }
        }
    }

    return unlinked;
}

async function isDirOnlyManagedSharedSymlinks(
    realPrimaryRoot: string,
    realWorktreeRoot: string,
    dirRel: string,
    sharedSet: ReadonlySet<string>
): Promise<boolean> {
    const dirAbs = resolve(realWorktreeRoot, dirRel);
    if (!isWithinRoot(dirAbs, realWorktreeRoot)) {
        return false;
    }
    let foundManaged = false;
    const stack: string[] = [dirRel];
    while (stack.length > 0) {
        const currentRel = stack.pop()!;
        const currentAbs = resolve(realWorktreeRoot, currentRel);
        let entries: Dirent[];
        try {
            entries = await readdir(currentAbs, { withFileTypes: true });
        } catch {
            return false;
        }
        for (const entry of entries) {
            const childRel = `${currentRel}/${entry.name}`;
            if (entry.isSymbolicLink()) {
                if (!sharedSet.has(childRel) || !(await isManagedSharedSymlink(realPrimaryRoot, realWorktreeRoot, childRel))) {
                    return false;
                }
                foundManaged = true;
                continue;
            }
            if (entry.isDirectory()) {
                stack.push(childRel);
                continue;
            }
            return false;
        }
    }
    return foundManaged;
}

export async function filterManagedSharedSymlinkPaths(
    primaryRoot: string,
    worktreeRoot: string,
    candidatePaths: readonly string[]
): Promise<Set<string>> {
    if (candidatePaths.length === 0) {
        return new Set();
    }
    const config = await loadDugongConfig(primaryRoot);
    const sharedDirectories = config?.worktree?.sharedDirectories ?? [];
    if (sharedDirectories.length === 0) {
        return new Set();
    }
    const sharedSet = new Set(sharedDirectories);

    let realPrimaryRoot: string;
    let realWorktreeRoot: string;
    try {
        realPrimaryRoot = await realpath(primaryRoot);
        realWorktreeRoot = await realpath(worktreeRoot);
    } catch {
        return new Set();
    }

    const managed = new Set<string>();
    for (const rawPath of candidatePaths) {
        const isDirEntry = rawPath.endsWith('/');
        const safeRel = normalizeSafeRelativePath(rawPath);
        if (!safeRel) {
            continue;
        }
        if (isDirEntry) {
            const prefix = `${safeRel}/`;
            const hasNestedShared = sharedDirectories.some((item) => item.startsWith(prefix));
            if (hasNestedShared && await isDirOnlyManagedSharedSymlinks(realPrimaryRoot, realWorktreeRoot, safeRel, sharedSet)) {
                managed.add(rawPath);
            }
            continue;
        }
        if (sharedSet.has(safeRel) && await isManagedSharedSymlink(realPrimaryRoot, realWorktreeRoot, safeRel)) {
            managed.add(rawPath);
        }
    }
    return managed;
}

function areWorktreeHooksSkipped(): boolean {
    const raw = process.env.DUGONG_WORKTREE_SKIP_HOOKS?.trim().toLowerCase();
    return raw === '1' || raw === 'true';
}

function resolveHookTimeoutMs(): number {
    const raw = Number(process.env.DUGONG_WORKTREE_HOOK_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HOOK_TIMEOUT_MS;
}

function buildHookEnv(
    context: WorktreeHookContext,
    extraEnv?: Record<string, string>
): Record<string, string> {
    return {
        ...sanitizeAgentChildEnv(process.env),
        ...(extraEnv ?? {}),
        DUGONG_ROOT_PATH: context.primaryRoot,
        DUGONG_WORKTREE_PATH: context.worktreePath,
        DUGONG_WORKTREE_NAME: context.worktreeName,
        DUGONG_WORKTREE_BRANCH: context.branch
    };
}

function hasExplicitErrexitFlag(flags: readonly string[]): boolean {
    for (let i = 0; i < flags.length; i += 1) {
        const token = flags[i];
        if (/^[-+][a-zA-Z]*e[a-zA-Z]*$/.test(token)) {
            return true;
        }
        if ((token === '-o' || token === '+o') && flags[i + 1] === 'errexit') {
            return true;
        }
    }
    return false;
}

function resolveHookInvocation(script: string): { command: string; args: string[] } {
    if (process.platform === 'win32') {
        return { command: 'cmd.exe', args: ['/d', '/s', '/c', script] };
    }
    if (!script.startsWith('#!')) {
        return { command: 'bash', args: ['-e', '-c', script] };
    }

    const newlineIndex = script.indexOf('\n');
    const firstLine = (newlineIndex === -1 ? script : script.slice(0, newlineIndex)).replace(/\r$/, '');
    const tokens = firstLine.slice(2).trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
        return { command: 'bash', args: ['-e', '-c', script] };
    }

    let command = tokens[0];
    let flags = tokens.slice(1);
    if (basename(command) === 'env') {
        let idx = 1;
        while (idx < tokens.length && tokens[idx].startsWith('-')) {
            idx += 1;
        }
        if (idx >= tokens.length) {
            return { command: 'bash', args: ['-e', '-c', script] };
        }
        command = tokens[idx];
        flags = tokens.slice(idx + 1);
    }

    if (!POSIX_SHELLS.has(basename(command))) {
        return { command: 'bash', args: ['-e', '-c', script] };
    }

    const shellArgs = hasExplicitErrexitFlag(flags) ? [...flags, '-c', script] : ['-e', ...flags, '-c', script];
    return { command, args: shellArgs };
}

function appendTail(current: string, chunk: Buffer | string, redactValues?: readonly string[]): string {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (!text) {
        return current;
    }
    const rawCombined = current + text;
    const combined = redactValues && redactValues.length > 0 ? redactSecrets(rawCombined, redactValues) : rawCombined;
    return combined.length > HOOK_OUTPUT_TAIL_CHARS ? combined.slice(-HOOK_OUTPUT_TAIL_CHARS) : combined;
}

function sanitizeHookResult(result: HookExecutionResult, redactValues?: readonly string[]): HookExecutionResult {
    if (!redactValues || redactValues.length === 0) {
        return result;
    }
    return {
        ...result,
        ...(result.stdout !== undefined ? { stdout: redactSecrets(result.stdout, redactValues) } : {}),
        ...(result.stderr !== undefined ? { stderr: redactSecrets(result.stderr, redactValues) } : {}),
        ...(result.error !== undefined ? { error: redactSecrets(result.error, redactValues) } : {})
    };
}

function killChildProcessTree(child: ChildProcess): void {
    const pid = child.pid;
    const sendSignal = (signal: NodeJS.Signals) => {
        if (pid && process.platform !== 'win32') {
            try {
                process.kill(-pid, signal);
                return;
            } catch {
                // Fall back to direct child signal.
            }
        }
        try {
            child.kill(signal);
        } catch {
            // Child already exited.
        }
    };

    sendSignal('SIGTERM');
    const escalation = setTimeout(() => sendSignal('SIGKILL'), HOOK_KILL_ESCALATION_MS);
    escalation.unref();
}

function formatHookFailure(details: {
    hookName: 'setup' | 'archive';
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    timeoutMs: number;
    stderr: string;
    stdout: string;
}): string {
    const detail = details.stderr.trim() || details.stdout.trim();
    const compactDetail = detail ? `: ${detail.replace(/\s+/g, ' ').slice(-400)}` : '';
    if (details.timedOut) {
        return `Worktree ${details.hookName} script timed out after ${details.timeoutMs}ms${compactDetail}`;
    }
    if (details.signal) {
        return `Worktree ${details.hookName} script terminated by signal ${details.signal}${compactDetail}`;
    }
    return `Worktree ${details.hookName} script failed with exit code ${details.exitCode ?? 'unknown'}${compactDetail}`;
}

async function runWorktreeHookScript(options: {
    script: string;
    cwd: string;
    hookName: 'setup' | 'archive';
    context: WorktreeHookContext;
    signal?: AbortSignal;
    extraEnv?: Record<string, string>;
    redactValues?: readonly string[];
}): Promise<HookExecutionResult> {
    if (areWorktreeHooksSkipped()) {
        logger.debug(`[WORKTREE SETUP] Skipping ${options.hookName} hook (DUGONG_WORKTREE_SKIP_HOOKS=1)`);
        return { ok: true, skipped: true };
    }

    const timeoutMs = resolveHookTimeoutMs();
    const { command, args } = resolveHookInvocation(options.script);
    const env = buildHookEnv(options.context, options.extraEnv);
    const redactValues = options.redactValues;

    return await new Promise<HookExecutionResult>((resolvePromise) => {
        if (options.signal?.aborted) {
            resolvePromise({ ok: false, error: `Worktree ${options.hookName} script aborted before start` });
            return;
        }

        const child = spawn(command, args, {
            cwd: options.cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32'
        });

        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;

        const finish = (result: HookExecutionResult) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeoutHandle);
            options.signal?.removeEventListener('abort', onAbort);
            resolvePromise(sanitizeHookResult(result, redactValues));
        };

        const onAbort = () => {
            killChildProcessTree(child);
            finish({ ok: false, stdout, stderr, error: `Worktree ${options.hookName} script cancelled` });
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const timeoutHandle = setTimeout(() => {
            timedOut = true;
            killChildProcessTree(child);
        }, timeoutMs);
        timeoutHandle.unref();

        child.stdout?.on('data', (chunk: Buffer) => {
            stdout = appendTail(stdout, chunk, redactValues);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = appendTail(stderr, chunk, redactValues);
        });
        child.on('error', (error) => {
            finish({
                ok: false,
                stdout,
                stderr,
                error: `Failed to execute worktree ${options.hookName} script: ${error.message}`
            });
        });
        child.on('close', (exitCode, signal) => {
            if (!timedOut && exitCode === 0) {
                finish({ ok: true, exitCode: 0, stdout, stderr });
                return;
            }
            finish({
                ok: false,
                timedOut,
                exitCode,
                signal,
                stdout,
                stderr,
                error: formatHookFailure({
                    hookName: options.hookName,
                    exitCode,
                    signal,
                    timedOut,
                    timeoutMs,
                    stderr,
                    stdout
                })
            });
        });
    });
}

async function resolveSetupSecretEnv(options: {
    primaryRoot: string;
    worktreeConfig: DugongWorktreeConfig | null;
    extraEnv?: Record<string, string>;
    secretBaseDir?: string;
}): Promise<{ extraEnv?: Record<string, string>; redactValues: string[] }> {
    if (options.extraEnv !== undefined) {
        return {
            extraEnv: options.extraEnv,
            redactValues: Object.values(options.extraEnv)
        };
    }
    const secretSpecs = options.worktreeConfig?.secrets;
    if (!secretSpecs || secretSpecs.length === 0) {
        return { extraEnv: undefined, redactValues: [] };
    }
    const resolved = await resolveProjectSecrets({
        repoRoot: options.primaryRoot,
        secretSpecs,
        ...(options.secretBaseDir ? { baseDir: options.secretBaseDir } : {})
    });
    for (const status of resolved.statuses) {
        if (status.status !== 'ready') {
            const detail = status.error ? ` (${status.error})` : '';
            logger.warn(
                `[WORKTREE SETUP] Secret ${status.name} is ${status.status}${detail}; run "dugong secrets check" to inspect.`
            );
        }
    }
    return {
        extraEnv: resolved.env,
        redactValues: Object.values(resolved.env)
    };
}

export async function initializeWorktreeSetup(options: {
    primaryRoot: string;
    worktreePath: string;
    worktreeName: string;
    branch: string;
    extraEnv?: Record<string, string>;
    secretBaseDir?: string;
}): Promise<WorktreeSetupResult> {
    const primaryConfig = await loadDugongConfig(options.primaryRoot);
    const sharedDirectories = await linkSharedDirectories(
        options.primaryRoot,
        options.worktreePath,
        primaryConfig?.worktree?.sharedDirectories ?? []
    );
    const copiedPaths = await applyWorktreeInclude(options.primaryRoot, options.worktreePath);

    const worktreeConfig = await loadDugongConfig(options.worktreePath);
    const setupPolicy: SetupAgentStartupPolicy = worktreeConfig?.setupAgentStartupPolicy ?? 'start-immediately';
    const setupScript = worktreeConfig?.scripts?.setup;

    if (!setupScript || areWorktreeHooksSkipped()) {
        return {
            sharedDirectories,
            copiedPaths,
            setupPolicy,
            setupOutcome: 'skipped'
        };
    }

    const { extraEnv, redactValues } = await resolveSetupSecretEnv({
        primaryRoot: options.primaryRoot,
        worktreeConfig,
        extraEnv: options.extraEnv,
        secretBaseDir: options.secretBaseDir
    });

    const hookContext: WorktreeHookContext = {
        primaryRoot: options.primaryRoot,
        worktreePath: options.worktreePath,
        worktreeName: options.worktreeName,
        branch: options.branch
    };

    if (setupPolicy === 'wait-for-setup') {
        const hookResult = await runWorktreeHookScript({
            script: setupScript,
            cwd: options.worktreePath,
            hookName: 'setup',
            context: hookContext,
            extraEnv,
            redactValues
        });
        if (!hookResult.ok) {
            logger.warn(`[WORKTREE SETUP] ${hookResult.error ?? 'Setup script failed'}`);
            return {
                sharedDirectories,
                copiedPaths,
                setupPolicy,
                setupOutcome: 'failed',
                setupError: hookResult.error ?? 'Worktree setup script failed'
            };
        }
        return {
            sharedDirectories,
            copiedPaths,
            setupPolicy,
            setupOutcome: 'succeeded'
        };
    }

    const abortController = new AbortController();
    const backgroundSetupPromise = runWorktreeHookScript({
        script: setupScript,
        cwd: options.worktreePath,
        hookName: 'setup',
        context: hookContext,
        signal: abortController.signal,
        extraEnv,
        redactValues
    }).then((result) => {
        if (!result.ok) {
            logger.warn(`[WORKTREE SETUP] Background setup script failed: ${result.error ?? 'unknown error'}`);
        } else {
            logger.debug(`[WORKTREE SETUP] Background setup script completed for ${options.worktreePath}`);
        }
        return result;
    }).catch((error: unknown) => {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const message = redactValues.length > 0 ? redactSecrets(rawMessage, redactValues) : rawMessage;
        logger.warn(`[WORKTREE SETUP] Background setup script threw: ${message}`);
        return { ok: false, error: message };
    });

    return {
        sharedDirectories,
        copiedPaths,
        setupPolicy,
        setupOutcome: 'started-in-background',
        backgroundSetupPromise,
        cancelBackgroundSetup: () => abortController.abort()
    };
}

export async function runWorktreeArchiveHook(options: {
    primaryRoot: string;
    worktreePath: string;
    worktreeName: string;
    branch: string;
    primaryConfig?: DugongWorktreeConfig | null;
}): Promise<HookExecutionResult> {
    const config = options.primaryConfig === undefined
        ? await loadDugongConfig(options.primaryRoot)
        : options.primaryConfig;
    const archiveScript = config?.scripts?.archive;
    if (!archiveScript) {
        return { ok: true, skipped: true };
    }
    return await runWorktreeHookScript({
        script: archiveScript,
        cwd: options.worktreePath,
        hookName: 'archive',
        context: {
            primaryRoot: options.primaryRoot,
            worktreePath: options.worktreePath,
            worktreeName: options.worktreeName,
            branch: options.branch
        }
    });
}
