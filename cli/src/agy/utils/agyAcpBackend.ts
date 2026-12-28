import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AcpSdkBackend } from '@/agent/backends/acp';
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand';
import type { SpawnWrapper } from '@/sandbox/bugfix';

/**
 * Env var `agy` reads in `compositeTokenStorage` to bypass the OS keyring and
 * read `~/.gemini/antigravity-cli/antigravity-oauth-token` directly.
 */
export const AGY_FORCE_FILE_TOKEN_STORAGE_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';

const AGY_SSH_SESSION_KEYS = ['SSH_CLIENT', 'SSH_CONNECTION', 'SSH_TTY'] as const;

export type AgyTokenStorageMode = 'default' | 'file' | 'keyring';

export function agyOAuthTokenPath(homeDir: string = homedir()): string {
    return join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

export function hasAgyFileToken(source: NodeJS.ProcessEnv = process.env): boolean {
    const homeDir = source.HOME || source.USERPROFILE || homedir();
    return existsSync(agyOAuthTokenPath(homeDir));
}

export function hasAgySshSessionEnv(source: NodeJS.ProcessEnv = process.env): boolean {
    return AGY_SSH_SESSION_KEYS.some((key) => Boolean(source[key]));
}

function hasPotentialOsKeyring(source: NodeJS.ProcessEnv): boolean {
    if (process.platform !== 'linux') return true;
    if (source.DBUS_SESSION_BUS_ADDRESS) return true;
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    return uid !== null && existsSync(`/run/user/${uid}/bus`);
}

/**
 * Picks the alternate agy token storage after an auth failure in `current`:
 * - When the host has SSH markers (`agy` read file storage), fall back to the
 *   OS keyring if one is reachable (e.g. runner started over SSH, sign-in done
 *   on desktop).
 * - Otherwise (`agy` tried the OS keyring), fall back to file storage if the
 *   saved OAuth token file exists (e.g. non-SSH runner where the user signed in
 *   over SSH).
 * Respects an explicit `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` override in `source`.
 */
export function alternateAgyTokenStorage(
    current: AgyTokenStorageMode,
    source: NodeJS.ProcessEnv = process.env
): Exclude<AgyTokenStorageMode, 'default'> | null {
    if (source[AGY_FORCE_FILE_TOKEN_STORAGE_ENV]) return null;
    if (current === 'default') {
        if (hasAgySshSessionEnv(source)) {
            return hasPotentialOsKeyring(source) ? 'keyring' : null;
        }
        return hasAgyFileToken(source) ? 'file' : null;
    }
    if (current === 'keyring') {
        return hasAgyFileToken(source) ? 'file' : null;
    }
    return hasPotentialOsKeyring(source) ? 'keyring' : null;
}

/**
 * Builds the environment for spawning `agy`.
 * By default (`tokenStorage: 'default'`), preserves `SSH_*` so `agy` chooses
 * the same credential store as a terminal in this environment (SSH -> file
 * storage, desktop -> OS keyring). Callers can explicitly select `'file'`
 * (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`) or `'keyring'` (strip SSH markers)
 * for isolated runs or auth-failure fallback.
 */
export function buildAgyAcpEnv(
    source: NodeJS.ProcessEnv = process.env,
    opts: { tokenStorage?: AgyTokenStorageMode } = {}
): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
        if (value !== undefined) env[key] = value;
    }
    const mode = opts.tokenStorage ?? 'default';
    if (mode === 'file') {
        env[AGY_FORCE_FILE_TOKEN_STORAGE_ENV] = 'true';
    } else if (mode === 'keyring') {
        delete env[AGY_FORCE_FILE_TOKEN_STORAGE_ENV];
        for (const key of AGY_SSH_SESSION_KEYS) {
            delete env[key];
        }
    }
    return env;
}

/** `addDirs` lets agy reach directories outside the session's (the task assistant's). */
export function createAgyAcpBackend(opts: {
    addDirs?: string[];
    wrapSpawn?: SpawnWrapper;
    disableTelemetry?: boolean;
    tokenStorage?: AgyTokenStorageMode;
} = {}): AcpSdkBackend {
    return new AcpSdkBackend({
        command: getAgentLaunchCommand('agy'),
        args: [
            'acp',
            ...(opts.disableTelemetry ? ['--disable-telemetry'] : []),
            ...(opts.addDirs ?? []).flatMap((dir) => ['--add-dir', dir])
        ],
        env: buildAgyAcpEnv(process.env, { tokenStorage: opts.tokenStorage }),
        flavor: 'agy',
        // agy streams agent_message_chunk as pure deltas; overlap-dedupe would eat
        // a repeated character at a chunk boundary (73-8 + 800 -> 73-800).
        textChunkMode: 'delta',
        // agy then asks its ask_question questions as form elicitations.
        elicitationForm: true,
        ...(opts.wrapSpawn ? { wrapSpawn: opts.wrapSpawn } : {})
    });
}
