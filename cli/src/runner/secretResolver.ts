import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveHapiHomeDir } from '@/configuration';
import { parseGitdirPointer } from '@/utils/gitIndexLock';
import { sanitizeAgentChildEnv } from '@/utils/sanitizeChildEnv';
import type { DugongSecretSpec } from './worktreeSetup';

const GLOBAL_SECRET_SCOPE = 'global';
const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_SECRET_NAME_LENGTH = 256;
const MAX_PARENT_WALK_DEPTH = 64;
const MAX_GITFILE_BYTES = 1 << 20;

const ONEPASSWORD_TIMEOUT_MS = 45_000;
const AWS_TIMEOUT_MS = 20_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;
const MAX_ERROR_DETAIL_CHARS = 300;

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const BINDINGS_FILENAME = 'bindings.json';
const VAULT_FILENAME = 'vault.json';
const VAULT_KEY_FILENAME = 'vault.key';
const VAULT_ALGORITHM = 'aes-256-gcm';
const VAULT_KEY_BYTES = 32;
const VAULT_IV_BYTES = 12;
const VAULT_AUTH_TAG_BYTES = 16;

type SecretBindingSource = 'local' | 'onepassword' | 'aws';
type SecretBindingScope = 'repo' | 'global';

type LocalSecretBinding = {
    source: 'local';
    updatedAt: number;
};

type OnePasswordSecretBinding = {
    source: 'onepassword';
    ref: string;
    account?: string;
    updatedAt: number;
};

type AwsSecretBinding = {
    source: 'aws';
    secretId: string;
    region?: string;
    profile?: string;
    jsonKey?: string;
    updatedAt: number;
};

type SecretBinding = LocalSecretBinding | OnePasswordSecretBinding | AwsSecretBinding;

type SecretBindingsStore = {
    version: 1;
    scopes: Record<string, Record<string, SecretBinding>>;
};

type EncryptedVaultEntry = {
    alg: typeof VAULT_ALGORITHM;
    iv: string;
    tag: string;
    ciphertext: string;
};

type LocalVaultStore = {
    version: 1;
    scopes: Record<string, Record<string, EncryptedVaultEntry>>;
};

type SecretCommandExecResult = {
    stdout: string;
    stderr: string;
};

type SecretCommandExecutor = (
    command: string,
    args: readonly string[],
    options: { timeoutMs: number; maxBuffer?: number }
) => Promise<SecretCommandExecResult>;

export type SecretCheckStatus = {
    name: string;
    required: boolean;
    description?: string;
    status: 'ready' | 'missing' | 'failed';
    source?: SecretBindingSource;
    scope?: SecretBindingScope;
    sourceDetail?: string;
    cached?: boolean;
    error?: string;
    hint?: string;
};

type ResolveProjectSecretsOptions = {
    repoRoot: string;
    secretSpecs: readonly DugongSecretSpec[];
    baseDir?: string;
    env?: NodeJS.ProcessEnv;
    bypassCache?: boolean;
    cacheTtlMs?: number;
    execCommand?: SecretCommandExecutor;
    now?: () => number;
};

type ResolveProjectSecretsResult = {
    env: Record<string, string>;
    statuses: SecretCheckStatus[];
};

export type BindSecretInput =
    | {
        source: 'local';
        value: string;
    }
    | {
        source: 'onepassword';
        ref: string;
        account?: string;
    }
    | {
        source: 'aws';
        secretId: string;
        region?: string;
        profile?: string;
        jsonKey?: string;
    };

type BindSecretOptions = {
    name: string;
    repoRoot?: string;
    global?: boolean;
    binding: BindSecretInput;
    baseDir?: string;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
};

export type BoundSecretSummary = {
    name: string;
    scope: SecretBindingScope;
    repoRoot?: string;
    source: SecretBindingSource;
    sourceDetail: string;
    updatedAt: number;
};

type UnbindSecretOptions = {
    name: string;
    repoRoot?: string;
    global?: boolean;
    baseDir?: string;
    env?: NodeJS.ProcessEnv;
};

type UnbindSecretResult = {
    name: string;
    scope: SecretBindingScope;
    repoRoot?: string;
    removed: boolean;
};

export type SecretListEntry = {
    name: string;
    declared: boolean;
    required: boolean;
    description?: string;
    bound: boolean;
    source?: SecretBindingSource;
    scope?: SecretBindingScope;
    sourceDetail?: string;
};

export type ProjectSecretsListResult = {
    scope: SecretBindingScope;
    repoRoot?: string;
    entries: SecretListEntry[];
};

type ListProjectSecretsOptions = {
    repoRoot?: string;
    global?: boolean;
    secretSpecs?: readonly DugongSecretSpec[];
    baseDir?: string;
    env?: NodeJS.ProcessEnv;
};

type CachedSecretEntry = {
    value: string;
    expiresAt: number;
};

type ProviderResolutionResult =
    | { ok: true; value: string }
    | { ok: false; error: string };

const secretCache = new Map<string, CachedSecretEntry>();
const inFlightResolutions = new Map<string, Promise<ProviderResolutionResult>>();

let exitCleanupRegistered = false;

function registerExitCacheCleanup(): void {
    if (exitCleanupRegistered) {
        return;
    }
    exitCleanupRegistered = true;
    process.once('exit', () => {
        secretCache.clear();
        inFlightResolutions.clear();
    });
}

export function clearSecretCache(): void {
    secretCache.clear();
    inFlightResolutions.clear();
}

export function isValidSecretName(name: string): boolean {
    return name.length > 0 && name.length <= MAX_SECRET_NAME_LENGTH && SECRET_NAME_RE.test(name);
}

function assertValidSecretName(name: string): string {
    const trimmed = name.trim();
    if (!isValidSecretName(trimmed)) {
        throw new Error(`Invalid secret name "${name}". Secret names must match /^[A-Z_][A-Z0-9_]*$/.`);
    }
    return trimmed;
}

function assertSafeCliArg(value: string, label: string, options?: { allowLeadingDash?: boolean }): string {
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error(`${label} cannot be empty.`);
    }
    if (CONTROL_CHAR_RE.test(trimmed)) {
        throw new Error(`${label} must not contain control characters or newlines.`);
    }
    if (!options?.allowLeadingDash && trimmed.startsWith('-')) {
        throw new Error(`${label} must not start with "-".`);
    }
    return trimmed;
}

function validateOnePasswordRef(rawRef: string): string {
    const ref = assertSafeCliArg(rawRef, '1Password reference');
    if (!ref.startsWith('op://') || ref.length <= 'op://'.length) {
        throw new Error('1Password reference must start with "op://" (for example: op://vault/item/field).');
    }
    return ref;
}

function resolveSecretsBaseDir(options?: { baseDir?: string; env?: NodeJS.ProcessEnv }): string {
    if (options?.baseDir) {
        return resolve(options.baseDir);
    }
    return join(resolveHapiHomeDir(options?.env ?? process.env), 'secrets');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isMissingFsError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
}

async function canonicalizePath(targetPath: string): Promise<string> {
    try {
        return await realpath(targetPath);
    } catch {
        return resolve(targetPath);
    }
}

async function isValidGitDirectory(dirPath: string): Promise<boolean> {
    const headStat = await stat(join(dirPath, 'HEAD')).catch(() => null);
    if (!headStat?.isFile()) {
        return false;
    }
    const [objectsStat, commonDirStat] = await Promise.all([
        stat(join(dirPath, 'objects')).catch(() => null),
        stat(join(dirPath, 'commondir')).catch(() => null)
    ]);
    return Boolean(objectsStat?.isDirectory() || commonDirStat?.isFile());
}

async function resolveCommonRepoRootFromGitFile(currentDir: string, dotGitPath: string): Promise<string | null> {
    try {
        const content = await readFile(dotGitPath, 'utf8');
        const pointer = parseGitdirPointer(content);
        if (!pointer) {
            return null;
        }
        const gitDir = await canonicalizePath(resolve(currentDir, pointer));
        if (!(await isValidGitDirectory(gitDir))) {
            return null;
        }
        const commonDirRaw = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => null);
        const commonDir = commonDirRaw?.trim()
            ? await canonicalizePath(resolve(gitDir, commonDirRaw.trim()))
            : gitDir;
        return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
    } catch {
        return null;
    }
}

export async function resolvePrimaryRepoKey(targetPath: string): Promise<string> {
    if (targetPath === GLOBAL_SECRET_SCOPE) {
        return GLOBAL_SECRET_SCOPE;
    }
    const canonicalStart = await canonicalizePath(targetPath);
    let current = canonicalStart;

    for (let depth = 0; depth < MAX_PARENT_WALK_DEPTH; depth += 1) {
        const dotGitPath = join(current, '.git');
        let dotGitStat: Stats | null = null;
        try {
            dotGitStat = await stat(dotGitPath);
        } catch (error) {
            if (!isMissingFsError(error)) {
                return canonicalStart;
            }
        }

        if (dotGitStat) {
            if (dotGitStat.isDirectory() && (await isValidGitDirectory(dotGitPath))) {
                return current;
            }
            if (dotGitStat.isFile() && dotGitStat.size <= MAX_GITFILE_BYTES) {
                const resolvedRoot = await resolveCommonRepoRootFromGitFile(current, dotGitPath);
                if (resolvedRoot) {
                    return resolvedRoot;
                }
            }
            return canonicalStart;
        }

        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }

    return canonicalStart;
}

async function ensureSecureDir(dirPath: string): Promise<void> {
    await mkdir(dirPath, { recursive: true, mode: DIR_MODE });
    if (process.platform !== 'win32') {
        await chmod(dirPath, DIR_MODE);
    }
}

async function writeFileAtomicSecure(filePath: string, content: string): Promise<void> {
    await ensureSecureDir(dirname(filePath));
    const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
    const tmpPath = `${filePath}.${suffix}.tmp`;
    try {
        await writeFile(tmpPath, content, { encoding: 'utf8', mode: FILE_MODE });
        if (process.platform !== 'win32') {
            await chmod(tmpPath, FILE_MODE);
        }
        await rename(tmpPath, filePath);
    } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
    }
}

async function readJsonFileOrNull(filePath: string): Promise<unknown | null> {
    try {
        const raw = await readFile(filePath, 'utf8');
        return JSON.parse(raw) as unknown;
    } catch (error) {
        if (isMissingFsError(error)) {
            return null;
        }
        throw new Error(`Failed to read ${basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function parseBindingRecord(raw: unknown): SecretBinding | null {
    if (!isPlainRecord(raw) || typeof raw.source !== 'string') {
        return null;
    }
    const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
    if (raw.source === 'local') {
        return { source: 'local', updatedAt };
    }
    if (raw.source === 'onepassword' && typeof raw.ref === 'string') {
        return {
            source: 'onepassword',
            ref: raw.ref,
            ...(typeof raw.account === 'string' && raw.account.trim() ? { account: raw.account.trim() } : {}),
            updatedAt
        };
    }
    if (raw.source === 'aws' && typeof raw.secretId === 'string') {
        return {
            source: 'aws',
            secretId: raw.secretId,
            ...(typeof raw.region === 'string' && raw.region.trim() ? { region: raw.region.trim() } : {}),
            ...(typeof raw.profile === 'string' && raw.profile.trim() ? { profile: raw.profile.trim() } : {}),
            ...(typeof raw.jsonKey === 'string' && raw.jsonKey.trim() ? { jsonKey: raw.jsonKey.trim() } : {}),
            updatedAt
        };
    }
    return null;
}

async function loadBindingsStore(baseDir: string): Promise<SecretBindingsStore> {
    const parsed = await readJsonFileOrNull(join(baseDir, BINDINGS_FILENAME));
    const scopes: Record<string, Record<string, SecretBinding>> = {};
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.scopes)) {
        return { version: 1, scopes };
    }
    for (const [scopeKey, rawEntries] of Object.entries(parsed.scopes)) {
        if (!isPlainRecord(rawEntries)) {
            continue;
        }
        const scopeMap: Record<string, SecretBinding> = {};
        for (const [name, rawBinding] of Object.entries(rawEntries)) {
            if (!isValidSecretName(name)) {
                continue;
            }
            const binding = parseBindingRecord(rawBinding);
            if (binding) {
                scopeMap[name] = binding;
            }
        }
        if (Object.keys(scopeMap).length > 0) {
            scopes[scopeKey] = scopeMap;
        }
    }
    return { version: 1, scopes };
}

async function saveBindingsStore(baseDir: string, store: SecretBindingsStore): Promise<void> {
    const payload = `${JSON.stringify(store, null, 2)}\n`;
    await writeFileAtomicSecure(join(baseDir, BINDINGS_FILENAME), payload);
}

async function readVaultKeyIfExists(keyPath: string): Promise<Buffer | null> {
    try {
        const encoded = (await readFile(keyPath, 'utf8')).trim();
        const key = Buffer.from(encoded, 'base64');
        if (key.length !== VAULT_KEY_BYTES) {
            throw new Error('Local vault key has invalid length.');
        }
        return key;
    } catch (error) {
        if (isMissingFsError(error)) {
            return null;
        }
        throw error;
    }
}

async function loadOrCreateVaultKey(baseDir: string): Promise<Buffer> {
    const keyPath = join(baseDir, VAULT_KEY_FILENAME);
    const existing = await readVaultKeyIfExists(keyPath);
    if (existing) {
        return existing;
    }
    await ensureSecureDir(baseDir);
    const freshKey = randomBytes(VAULT_KEY_BYTES);
    try {
        await writeFile(keyPath, `${freshKey.toString('base64')}\n`, {
            encoding: 'utf8',
            mode: FILE_MODE,
            flag: 'wx'
        });
        if (process.platform !== 'win32') {
            await chmod(keyPath, FILE_MODE);
        }
        return freshKey;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            const raced = await readVaultKeyIfExists(keyPath);
            if (raced) {
                return raced;
            }
        }
        throw error;
    }
}

function parseVaultEntry(raw: unknown): EncryptedVaultEntry | null {
    if (!isPlainRecord(raw)) {
        return null;
    }
    if (
        raw.alg !== VAULT_ALGORITHM ||
        typeof raw.iv !== 'string' ||
        typeof raw.tag !== 'string' ||
        typeof raw.ciphertext !== 'string'
    ) {
        return null;
    }
    return {
        alg: VAULT_ALGORITHM,
        iv: raw.iv,
        tag: raw.tag,
        ciphertext: raw.ciphertext
    };
}

async function loadLocalVaultStore(baseDir: string): Promise<LocalVaultStore> {
    const parsed = await readJsonFileOrNull(join(baseDir, VAULT_FILENAME));
    const scopes: Record<string, Record<string, EncryptedVaultEntry>> = {};
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.scopes)) {
        return { version: 1, scopes };
    }
    for (const [scopeKey, rawEntries] of Object.entries(parsed.scopes)) {
        if (!isPlainRecord(rawEntries)) {
            continue;
        }
        const scopeMap: Record<string, EncryptedVaultEntry> = {};
        for (const [name, rawEntry] of Object.entries(rawEntries)) {
            const entry = parseVaultEntry(rawEntry);
            if (entry) {
                scopeMap[name] = entry;
            }
        }
        if (Object.keys(scopeMap).length > 0) {
            scopes[scopeKey] = scopeMap;
        }
    }
    return { version: 1, scopes };
}

async function saveLocalVaultStore(baseDir: string, store: LocalVaultStore): Promise<void> {
    const payload = `${JSON.stringify(store, null, 2)}\n`;
    await writeFileAtomicSecure(join(baseDir, VAULT_FILENAME), payload);
}

function encryptVaultSecret(
    key: Buffer,
    scopeKey: string,
    name: string,
    plaintext: string
): EncryptedVaultEntry {
    const iv = randomBytes(VAULT_IV_BYTES);
    const cipher = createCipheriv(VAULT_ALGORITHM, key, iv);
    cipher.setAAD(Buffer.from(`${scopeKey}\0${name}`, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
        alg: VAULT_ALGORITHM,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: ciphertext.toString('base64')
    };
}

function decryptVaultSecret(
    key: Buffer,
    scopeKey: string,
    name: string,
    entry: EncryptedVaultEntry
): string {
    const iv = Buffer.from(entry.iv, 'base64');
    const tag = Buffer.from(entry.tag, 'base64');
    const ciphertext = Buffer.from(entry.ciphertext, 'base64');
    if (iv.length !== VAULT_IV_BYTES || tag.length !== VAULT_AUTH_TAG_BYTES) {
        throw new Error('Encrypted vault entry is malformed.');
    }
    const decipher = createDecipheriv(VAULT_ALGORITHM, key, iv);
    decipher.setAAD(Buffer.from(`${scopeKey}\0${name}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

async function setLocalVaultSecret(
    baseDir: string,
    scopeKey: string,
    name: string,
    plaintext: string
): Promise<void> {
    const key = await loadOrCreateVaultKey(baseDir);
    const vault = await loadLocalVaultStore(baseDir);
    if (!vault.scopes[scopeKey]) {
        vault.scopes[scopeKey] = {};
    }
    vault.scopes[scopeKey][name] = encryptVaultSecret(key, scopeKey, name, plaintext);
    await saveLocalVaultStore(baseDir, vault);
}

async function deleteLocalVaultSecret(baseDir: string, scopeKey: string, name: string): Promise<void> {
    const vaultPath = join(baseDir, VAULT_FILENAME);
    const parsed = await readJsonFileOrNull(vaultPath).catch(() => null);
    if (!parsed) {
        return;
    }
    const vault = await loadLocalVaultStore(baseDir);
    const scopeEntries = vault.scopes[scopeKey];
    if (!scopeEntries || !(name in scopeEntries)) {
        return;
    }
    delete scopeEntries[name];
    if (Object.keys(scopeEntries).length === 0) {
        delete vault.scopes[scopeKey];
    }
    await saveLocalVaultStore(baseDir, vault);
}

async function readLocalVaultSecret(
    baseDir: string,
    scopeKey: string,
    name: string
): Promise<ProviderResolutionResult> {
    try {
        const key = await readVaultKeyIfExists(join(baseDir, VAULT_KEY_FILENAME));
        if (!key) {
            return { ok: false, error: 'Local vault key is missing; re-bind secret with --local-stdin.' };
        }
        const vault = await loadLocalVaultStore(baseDir);
        const entry = vault.scopes[scopeKey]?.[name];
        if (!entry) {
            return { ok: false, error: 'Local vault entry is missing; re-bind secret with --local-stdin.' };
        }
        return { ok: true, value: decryptVaultSecret(key, scopeKey, name, entry) };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: `Failed to decrypt local vault secret: ${message}` };
    }
}

function defaultExecSecretCommand(
    command: string,
    args: readonly string[],
    options: { timeoutMs: number; maxBuffer?: number }
): Promise<SecretCommandExecResult> {
    return new Promise((resolvePromise, rejectPromise) => {
        execFile(
            command,
            [...args],
            {
                shell: false,
                timeout: options.timeoutMs,
                killSignal: 'SIGTERM',
                maxBuffer: options.maxBuffer ?? MAX_CLI_OUTPUT_BYTES,
                windowsHide: true,
                encoding: 'utf8',
                env: sanitizeAgentChildEnv(process.env)
            },
            (error, stdout, stderr) => {
                if (error) {
                    const enriched = error as NodeJS.ErrnoException & {
                        stderr?: string;
                        killed?: boolean;
                        signal?: NodeJS.Signals | null;
                    };
                    enriched.stderr = typeof stderr === 'string' ? stderr : '';
                    rejectPromise(enriched);
                    return;
                }
                resolvePromise({
                    stdout: typeof stdout === 'string' ? stdout : '',
                    stderr: typeof stderr === 'string' ? stderr : ''
                });
            }
        );
    });
}

function formatProviderCliError(
    providerLabel: string,
    binaryName: string,
    targetLabel: string,
    timeoutMs: number,
    error: unknown
): string {
    const err = error as NodeJS.ErrnoException & {
        stderr?: unknown;
        killed?: boolean;
        signal?: NodeJS.Signals | null;
    };
    if (err?.code === 'ENOENT') {
        return `${providerLabel} CLI ("${binaryName}") not found in PATH.`;
    }
    if (err?.killed || err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM' || err?.signal === 'SIGKILL') {
        return `${providerLabel} CLI timed out after ${Math.round(timeoutMs / 1000)}s while reading "${targetLabel}".`;
    }
    const rawStderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    const detail = rawStderr || (error instanceof Error ? error.message : String(error));
    const compact = detail.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_DETAIL_CHARS);
    return compact
        ? `${providerLabel} CLI failed: ${compact}`
        : `${providerLabel} CLI failed while reading "${targetLabel}".`;
}

async function resolveOnePasswordSecret(
    binding: OnePasswordSecretBinding,
    execCommand: SecretCommandExecutor
): Promise<ProviderResolutionResult> {
    let ref: string;
    let account: string | undefined;
    try {
        ref = validateOnePasswordRef(binding.ref);
        account = binding.account ? assertSafeCliArg(binding.account, '1Password account') : undefined;
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    const args = account
        ? ['read', '--no-newline', '--account', account, ref]
        : ['read', '--no-newline', ref];

    try {
        const result = await execCommand('op', args, {
            timeoutMs: ONEPASSWORD_TIMEOUT_MS,
            maxBuffer: MAX_CLI_OUTPUT_BYTES
        });
        return { ok: true, value: result.stdout };
    } catch (error) {
        return {
            ok: false,
            error: formatProviderCliError('1Password', 'op', ref, ONEPASSWORD_TIMEOUT_MS, error)
        };
    }
}

function extractAwsJsonField(rawValue: string, secretId: string, jsonKey: string): ProviderResolutionResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawValue);
    } catch {
        return {
            ok: false,
            error: `AWS secret "${secretId}" is not valid JSON; cannot extract jsonKey "${jsonKey}".`
        };
    }
    if (!isPlainRecord(parsed)) {
        return {
            ok: false,
            error: `AWS secret "${secretId}" is not a JSON object; cannot extract jsonKey "${jsonKey}".`
        };
    }
    if (!Object.prototype.hasOwnProperty.call(parsed, jsonKey)) {
        return {
            ok: false,
            error: `AWS secret "${secretId}" JSON object does not contain key "${jsonKey}".`
        };
    }
    const fieldValue = parsed[jsonKey];
    if (typeof fieldValue === 'string') {
        return { ok: true, value: fieldValue };
    }
    if (typeof fieldValue === 'number' || typeof fieldValue === 'boolean') {
        return { ok: true, value: String(fieldValue) };
    }
    return {
        ok: false,
        error: `AWS secret "${secretId}" JSON key "${jsonKey}" must be a scalar string, number, or boolean.`
    };
}

async function resolveAwsSecret(
    binding: AwsSecretBinding,
    execCommand: SecretCommandExecutor
): Promise<ProviderResolutionResult> {
    let secretId: string;
    let region: string | undefined;
    let profile: string | undefined;
    try {
        secretId = assertSafeCliArg(binding.secretId, 'AWS secretId');
        region = binding.region ? assertSafeCliArg(binding.region, 'AWS region') : undefined;
        profile = binding.profile ? assertSafeCliArg(binding.profile, 'AWS profile') : undefined;
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    const args = ['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--query', 'SecretString', '--output', 'text'];
    if (region) {
        args.push('--region', region);
    }
    if (profile) {
        args.push('--profile', profile);
    }

    try {
        const result = await execCommand('aws', args, {
            timeoutMs: AWS_TIMEOUT_MS,
            maxBuffer: MAX_CLI_OUTPUT_BYTES
        });
        const rawValue = result.stdout.replace(/\r?\n$/, '');
        if (binding.jsonKey) {
            return extractAwsJsonField(rawValue, secretId, binding.jsonKey);
        }
        return { ok: true, value: rawValue };
    } catch (error) {
        return {
            ok: false,
            error: formatProviderCliError('AWS Secrets Manager', 'aws', secretId, AWS_TIMEOUT_MS, error)
        };
    }
}

function formatBindingSourceDetail(binding: SecretBinding): string {
    if (binding.source === 'local') {
        return 'local vault';
    }
    if (binding.source === 'onepassword') {
        return binding.account ? `${binding.ref} (account: ${binding.account})` : binding.ref;
    }
    const meta: string[] = [];
    if (binding.region) {
        meta.push(`region=${binding.region}`);
    }
    if (binding.profile) {
        meta.push(`profile=${binding.profile}`);
    }
    if (binding.jsonKey) {
        meta.push(`jsonKey=${binding.jsonKey}`);
    }
    return meta.length > 0 ? `aws:${binding.secretId} (${meta.join(', ')})` : `aws:${binding.secretId}`;
}

function buildMissingHint(name: string): string {
    return `Bind locally via: dugong secrets bind ${name} --onepassword op://vault/item/field | --aws <secretId> | --local-stdin`;
}

function buildFailureHint(name: string, source: SecretBindingSource): string {
    if (source === 'onepassword') {
        return 'Verify local 1Password CLI login with "op whoami" and check the op:// reference.';
    }
    if (source === 'aws') {
        return 'Verify local AWS CLI login with "aws sts get-caller-identity" and check secret permissions.';
    }
    return `Re-bind local secret via: printf '%s' '<value>' | dugong secrets bind ${name} --local-stdin`;
}

function resolveBindingForSecret(
    store: SecretBindingsStore,
    repoKey: string,
    name: string
): { binding: SecretBinding; scope: SecretBindingScope; scopeKey: string } | null {
    const repoBinding = store.scopes[repoKey]?.[name];
    if (repoBinding) {
        return { binding: repoBinding, scope: 'repo', scopeKey: repoKey };
    }
    const globalBinding = store.scopes[GLOBAL_SECRET_SCOPE]?.[name];
    if (globalBinding) {
        return { binding: globalBinding, scope: 'global', scopeKey: GLOBAL_SECRET_SCOPE };
    }
    return null;
}

function buildCacheKey(
    baseDir: string,
    scopeKey: string,
    name: string,
    binding: SecretBinding
): string {
    return `${baseDir}\0${scopeKey}\0${name}\0${JSON.stringify(binding)}`;
}

async function resolveBoundSecretWithCache(options: {
    baseDir: string;
    scopeKey: string;
    name: string;
    binding: SecretBinding;
    bypassCache: boolean;
    cacheTtlMs: number;
    execCommand: SecretCommandExecutor;
    now: () => number;
}): Promise<{ result: ProviderResolutionResult; cached: boolean }> {
    registerExitCacheCleanup();
    const cacheKey = buildCacheKey(options.baseDir, options.scopeKey, options.name, options.binding);

    if (!options.bypassCache) {
        const cached = secretCache.get(cacheKey);
        if (cached && cached.expiresAt > options.now()) {
            return { result: { ok: true, value: cached.value }, cached: true };
        }
        if (cached) {
            secretCache.delete(cacheKey);
        }
        const pending = inFlightResolutions.get(cacheKey);
        if (pending) {
            return { result: await pending, cached: false };
        }
    }

    const execute = async (): Promise<ProviderResolutionResult> => {
        if (options.binding.source === 'local') {
            return await readLocalVaultSecret(options.baseDir, options.scopeKey, options.name);
        }
        if (options.binding.source === 'onepassword') {
            return await resolveOnePasswordSecret(options.binding, options.execCommand);
        }
        return await resolveAwsSecret(options.binding, options.execCommand);
    };

    const promise = execute();
    if (!options.bypassCache) {
        inFlightResolutions.set(cacheKey, promise);
    }

    try {
        const result = await promise;
        if (result.ok && options.cacheTtlMs > 0) {
            secretCache.set(cacheKey, {
                value: result.value,
                expiresAt: options.now() + options.cacheTtlMs
            });
        } else if (!result.ok) {
            secretCache.delete(cacheKey);
        }
        return { result, cached: false };
    } finally {
        if (!options.bypassCache && inFlightResolutions.get(cacheKey) === promise) {
            inFlightResolutions.delete(cacheKey);
        }
    }
}

export function redactSecrets(text: string, secretValues: Iterable<string>): string {
    if (!text) {
        return text;
    }
    const needles = new Set<string>();
    for (const rawValue of secretValues) {
        if (typeof rawValue !== 'string' || rawValue.length === 0) {
            continue;
        }
        needles.add(rawValue);
        const jsonEscaped = JSON.stringify(rawValue).slice(1, -1);
        if (jsonEscaped && jsonEscaped !== rawValue) {
            needles.add(jsonEscaped);
        }
    }
    if (needles.size === 0) {
        return text;
    }
    const ordered = [...needles].sort((a, b) => b.length - a.length);
    let redacted = text;
    for (const needle of ordered) {
        if (redacted.includes(needle)) {
            redacted = redacted.replaceAll(needle, () => '[REDACTED]');
        }
    }
    return redacted;
}

export async function resolveProjectSecrets(
    options: ResolveProjectSecretsOptions
): Promise<ResolveProjectSecretsResult> {
    if (options.secretSpecs.length === 0) {
        return { env: {}, statuses: [] };
    }

    const baseDir = resolveSecretsBaseDir({ baseDir: options.baseDir, env: options.env });
    const repoKey = await resolvePrimaryRepoKey(options.repoRoot);
    const bypassCache = options.bypassCache === true;
    const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const execCommand = options.execCommand ?? defaultExecSecretCommand;
    const now = options.now ?? Date.now;

    let store: SecretBindingsStore;
    try {
        store = await loadBindingsStore(baseDir);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            env: {},
            statuses: options.secretSpecs.map((spec) => ({
                name: spec.name,
                required: spec.required,
                ...(spec.description ? { description: spec.description } : {}),
                status: 'failed',
                error: message,
                hint: buildMissingHint(spec.name)
            }))
        };
    }

    const resolvedEntries = await Promise.all(
        options.secretSpecs.map(async (spec): Promise<{ name: string; value?: string; status: SecretCheckStatus }> => {
            if (!isValidSecretName(spec.name)) {
                return {
                    name: spec.name,
                    status: {
                        name: spec.name,
                        required: spec.required,
                        ...(spec.description ? { description: spec.description } : {}),
                        status: 'failed',
                        error: `Invalid secret name "${spec.name}".`
                    }
                };
            }

            const bound = resolveBindingForSecret(store, repoKey, spec.name);
            if (!bound) {
                return {
                    name: spec.name,
                    status: {
                        name: spec.name,
                        required: spec.required,
                        ...(spec.description ? { description: spec.description } : {}),
                        status: 'missing',
                        hint: buildMissingHint(spec.name)
                    }
                };
            }

            const sourceDetail = formatBindingSourceDetail(bound.binding);
            const { result, cached } = await resolveBoundSecretWithCache({
                baseDir,
                scopeKey: bound.scopeKey,
                name: spec.name,
                binding: bound.binding,
                bypassCache,
                cacheTtlMs,
                execCommand,
                now
            });

            if (result.ok) {
                return {
                    name: spec.name,
                    value: result.value,
                    status: {
                        name: spec.name,
                        required: spec.required,
                        ...(spec.description ? { description: spec.description } : {}),
                        status: 'ready',
                        source: bound.binding.source,
                        scope: bound.scope,
                        sourceDetail,
                        cached
                    }
                };
            }

            return {
                name: spec.name,
                status: {
                    name: spec.name,
                    required: spec.required,
                    ...(spec.description ? { description: spec.description } : {}),
                    status: 'failed',
                    source: bound.binding.source,
                    scope: bound.scope,
                    sourceDetail,
                    error: result.error,
                    hint: buildFailureHint(spec.name, bound.binding.source)
                }
            };
        })
    );

    const env: Record<string, string> = {};
    for (const entry of resolvedEntries) {
        if (entry.value !== undefined) {
            env[entry.name] = entry.value;
        }
    }

    const secretValues = Object.values(env);
    const statuses = resolvedEntries.map((entry) => {
        if (entry.status.error && secretValues.length > 0) {
            return {
                ...entry.status,
                error: redactSecrets(entry.status.error, secretValues)
            };
        }
        return entry.status;
    });

    return { env, statuses };
}

function buildValidatedBindingRecord(input: BindSecretInput, updatedAt: number): SecretBinding {
    if (input.source === 'local') {
        if (typeof input.value !== 'string' || input.value.length === 0) {
            throw new Error('Refusing to bind an empty local secret value.');
        }
        return { source: 'local', updatedAt };
    }
    if (input.source === 'onepassword') {
        const ref = validateOnePasswordRef(input.ref);
        const account = input.account ? assertSafeCliArg(input.account, '1Password account') : undefined;
        return {
            source: 'onepassword',
            ref,
            ...(account ? { account } : {}),
            updatedAt
        };
    }
    const secretId = assertSafeCliArg(input.secretId, 'AWS secretId');
    const region = input.region ? assertSafeCliArg(input.region, 'AWS region') : undefined;
    const profile = input.profile ? assertSafeCliArg(input.profile, 'AWS profile') : undefined;
    const jsonKey = input.jsonKey ? assertSafeCliArg(input.jsonKey, 'AWS jsonKey', { allowLeadingDash: true }) : undefined;
    return {
        source: 'aws',
        secretId,
        ...(region ? { region } : {}),
        ...(profile ? { profile } : {}),
        ...(jsonKey ? { jsonKey } : {}),
        updatedAt
    };
}

async function resolveTargetScopeKey(options: { repoRoot?: string; global?: boolean }): Promise<{
    scope: SecretBindingScope;
    scopeKey: string;
    repoRoot?: string;
}> {
    if (options.global) {
        return { scope: 'global', scopeKey: GLOBAL_SECRET_SCOPE };
    }
    if (!options.repoRoot) {
        throw new Error('Either repoRoot or global: true must be specified.');
    }
    const repoKey = await resolvePrimaryRepoKey(options.repoRoot);
    return { scope: 'repo', scopeKey: repoKey, repoRoot: repoKey };
}

export async function bindSecret(options: BindSecretOptions): Promise<BoundSecretSummary> {
    const name = assertValidSecretName(options.name);
    const baseDir = resolveSecretsBaseDir({ baseDir: options.baseDir, env: options.env });
    const target = await resolveTargetScopeKey(options);
    const updatedAt = (options.now ?? Date.now)();
    const record = buildValidatedBindingRecord(options.binding, updatedAt);

    if (options.binding.source === 'local') {
        await setLocalVaultSecret(baseDir, target.scopeKey, name, options.binding.value);
    } else {
        await deleteLocalVaultSecret(baseDir, target.scopeKey, name);
    }

    const store = await loadBindingsStore(baseDir);
    if (!store.scopes[target.scopeKey]) {
        store.scopes[target.scopeKey] = {};
    }
    store.scopes[target.scopeKey][name] = record;
    await saveBindingsStore(baseDir, store);
    clearSecretCache();

    return {
        name,
        scope: target.scope,
        ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
        source: record.source,
        sourceDetail: formatBindingSourceDetail(record),
        updatedAt
    };
}

export async function unbindSecret(options: UnbindSecretOptions): Promise<UnbindSecretResult> {
    const name = assertValidSecretName(options.name);
    const baseDir = resolveSecretsBaseDir({ baseDir: options.baseDir, env: options.env });
    const target = await resolveTargetScopeKey(options);
    const store = await loadBindingsStore(baseDir);
    const scopeEntries = store.scopes[target.scopeKey];
    const existed = Boolean(scopeEntries && name in scopeEntries);

    if (existed && scopeEntries) {
        delete scopeEntries[name];
        if (Object.keys(scopeEntries).length === 0) {
            delete store.scopes[target.scopeKey];
        }
        await saveBindingsStore(baseDir, store);
    }

    await deleteLocalVaultSecret(baseDir, target.scopeKey, name);
    clearSecretCache();

    return {
        name,
        scope: target.scope,
        ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
        removed: existed
    };
}

export async function listProjectSecrets(
    options: ListProjectSecretsOptions
): Promise<ProjectSecretsListResult> {
    const baseDir = resolveSecretsBaseDir({ baseDir: options.baseDir, env: options.env });
    const target = await resolveTargetScopeKey(options);
    const store = await loadBindingsStore(baseDir);
    const specs = options.secretSpecs ?? [];
    const seen = new Set<string>();
    const entries: SecretListEntry[] = [];

    for (const spec of specs) {
        seen.add(spec.name);
        const bound = target.scope === 'global'
            ? (store.scopes[GLOBAL_SECRET_SCOPE]?.[spec.name]
                ? { binding: store.scopes[GLOBAL_SECRET_SCOPE][spec.name], scope: 'global' as const }
                : null)
            : resolveBindingForSecret(store, target.scopeKey, spec.name);
        entries.push({
            name: spec.name,
            declared: true,
            required: spec.required,
            ...(spec.description ? { description: spec.description } : {}),
            bound: bound !== null,
            ...(bound
                ? {
                    source: bound.binding.source,
                    scope: bound.scope,
                    sourceDetail: formatBindingSourceDetail(bound.binding)
                }
                : {})
        });
    }

    const scopeBindings = store.scopes[target.scopeKey] ?? {};
    for (const [name, binding] of Object.entries(scopeBindings).sort(([a], [b]) => a.localeCompare(b))) {
        if (seen.has(name)) {
            continue;
        }
        entries.push({
            name,
            declared: false,
            required: false,
            bound: true,
            source: binding.source,
            scope: target.scope,
            sourceDetail: formatBindingSourceDetail(binding)
        });
    }

    return {
        scope: target.scope,
        ...(target.repoRoot ? { repoRoot: target.repoRoot } : {}),
        entries
    };
}
