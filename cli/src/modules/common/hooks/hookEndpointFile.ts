import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

const HOOK_PORT_KEY = 'DUGONG_HOOK_PORT';
const HOOK_TOKEN_KEY = 'DUGONG_HOOK_TOKEN';
const HOOK_ENDPOINT_FILE_MODE = 0o600;
const MAX_PORT = 65535;
const SAFE_SCOPE_RE = /^[A-Za-z0-9_-]{1,96}$/;

export interface HookEndpoint {
    readonly port: number;
    readonly token: string;
}

function isValidHookPort(port: unknown): port is number {
    return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= MAX_PORT;
}

function parseHookPortValue(raw: string): number | null {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const port = Number(trimmed);
    return isValidHookPort(port) ? port : null;
}

function isValidHookToken(token: unknown): token is string {
    return (
        typeof token === 'string'
        && token.length > 0
        && token.trim().length > 0
        && !/[\r\n\0]/.test(token)
    );
}

function normalizeHookScopeSegment(scopeId: string): string {
    const trimmed = scopeId.trim();
    if (SAFE_SCOPE_RE.test(trimmed)) {
        return trimmed;
    }
    const safePrefix = trimmed
        .replace(/[^A-Za-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48);
    const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
    return safePrefix ? `${safePrefix}-${digest}` : `scope-${digest}`;
}

/**
 * Atomically write `content` to `filePath` via temp file + rename, skipping
 * the write completely (preserving mtime and inode) when existing bytes match.
 *
 * Returns `true` when the file was written, `false` when skipped as unchanged.
 */
export function writeFileIfChanged(
    filePath: string,
    content: string | Uint8Array,
    options?: { mode?: number }
): boolean {
    const nextBuffer = typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength);

    try {
        const existing = readFileSync(filePath);
        if (existing.equals(nextBuffer)) {
            return false;
        }
    } catch {
        // Target missing or unreadable; proceed with atomic write.
    }

    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });

    const tempPath = join(
        dir,
        `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    );

    try {
        writeFileSync(
            tempPath,
            nextBuffer,
            options?.mode !== undefined ? { mode: options.mode } : undefined
        );
        if (options?.mode !== undefined && process.platform !== 'win32') {
            chmodSync(tempPath, options.mode);
        }
        renameSync(tempPath, filePath);
        return true;
    } catch (error) {
        try {
            unlinkSync(tempPath);
        } catch {
            // Best-effort cleanup of temp file.
        }
        throw error;
    }
}

/**
 * Resolve a deterministic, session-scoped `endpoint.env` path so restarts of
 * the same session reuse one path while concurrent sessions stay isolated.
 */
export function resolveHookEndpointFilePath(
    flavor: 'claude' | 'codex' | 'agy',
    scopeId: string,
    baseDir?: string
): string {
    const hooksDir = baseDir ?? join(configuration.happyHomeDir, 'tmp', 'hooks');
    const safeScope = normalizeHookScopeSegment(scopeId);
    return join(hooksDir, `${flavor}-${safeScope}.endpoint.env`);
}

/**
 * Atomically write a POSIX KEY=VALUE `endpoint.env` file with 0o600 permissions.
 * Skips rewriting when the on-disk bytes are already identical.
 */
export function writeHookEndpointFile(
    filePath: string,
    endpoint: HookEndpoint
): boolean {
    if (!isValidHookPort(endpoint.port)) {
        throw new Error(`Invalid hook endpoint port: ${String(endpoint.port)}`);
    }
    if (!isValidHookToken(endpoint.token)) {
        throw new Error('Invalid hook endpoint token: must be a non-empty single-line string');
    }

    const content = `${HOOK_PORT_KEY}=${endpoint.port}\n${HOOK_TOKEN_KEY}=${endpoint.token}\n`;
    return writeFileIfChanged(filePath, content, { mode: HOOK_ENDPOINT_FILE_MODE });
}

/**
 * Read and validate `{ port, token }` from an `endpoint.env` file.
 * Returns `null` on missing, unreadable, malformed, or invalid files without throwing.
 */
export function readHookEndpointFile(filePath: string): HookEndpoint | null {
    if (!filePath) {
        return null;
    }

    let raw: string;
    try {
        raw = readFileSync(filePath, 'utf8');
    } catch {
        return null;
    }

    if (raw.includes('\0')) {
        return null;
    }

    let port: number | null = null;
    let token: string | null = null;

    for (const rawLine of raw.split(/\r?\n/)) {
        const trimmedStart = rawLine.trimStart();
        if (!trimmedStart || trimmedStart.startsWith('#')) {
            continue;
        }
        const normalized = trimmedStart.startsWith('export ')
            ? trimmedStart.slice('export '.length).trimStart()
            : trimmedStart;
        const eqIndex = normalized.indexOf('=');
        if (eqIndex <= 0) {
            return null;
        }
        const key = normalized.slice(0, eqIndex).trim();
        const value = normalized.slice(eqIndex + 1);

        if (key === HOOK_PORT_KEY) {
            const parsedPort = parseHookPortValue(value);
            if (parsedPort === null) {
                return null;
            }
            port = parsedPort;
        } else if (key === HOOK_TOKEN_KEY) {
            if (!isValidHookToken(value)) {
                return null;
            }
            token = value;
        }
    }

    if (port === null || token === null) {
        return null;
    }

    return { port, token };
}

/**
 * Safely remove an `endpoint.env` file on shutdown, swallowing ENOENT.
 *
 * When `expected` is provided, skips removal if the file has already been
 * overwritten by a newer hook server instance with a different endpoint.
 */
export function cleanupHookEndpointFile(
    filePath: string,
    expected?: HookEndpoint
): void {
    if (expected) {
        const current = readHookEndpointFile(filePath);
        if (
            current !== null
            && (current.port !== expected.port || current.token !== expected.token)
        ) {
            return;
        }
    }

    try {
        unlinkSync(filePath);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') {
            return;
        }
        logger.debug(`[hookEndpointFile] Failed to cleanup hook endpoint file ${filePath}: ${error}`);
    }
}
