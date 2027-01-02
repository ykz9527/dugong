import { execFileSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    bindSecret,
    clearSecretCache,
    isValidSecretName,
    listProjectSecrets,
    redactSecrets,
    resolvePrimaryRepoKey,
    resolveProjectSecrets,
    unbindSecret
} from './secretResolver';

describe('secretResolver', () => {
    const temps: string[] = [];
    const savedEnv = new Map<string, string | undefined>();

    function setEnv(key: string, value: string | undefined): void {
        if (!savedEnv.has(key)) {
            savedEnv.set(key, process.env[key]);
        }
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    function tempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        temps.push(dir);
        return dir;
    }

    function git(cwd: string, args: string[]): void {
        execFileSync('git', args, {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'test',
                GIT_COMMITTER_EMAIL: 'test@example.com'
            }
        });
    }

    afterEach(() => {
        clearSecretCache();
        for (const [key, value] of savedEnv.entries()) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        savedEnv.clear();

        for (const dir of temps.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('validates secret environment variable names strictly', () => {
        expect(isValidSecretName('DATABASE_URL')).toBe(true);
        expect(isValidSecretName('_INTERNAL_KEY_2')).toBe(true);
        expect(isValidSecretName('lowercase')).toBe(false);
        expect(isValidSecretName('1_LEADING_DIGIT')).toBe(false);
        expect(isValidSecretName('BAD-DASH')).toBe(false);
        expect(isValidSecretName('HAS SPACE')).toBe(false);
        expect(isValidSecretName('')).toBe(false);
    });

    it('stores local secrets encrypted with strict 0o600/0o700 permissions and never writes .env to repo', async () => {
        const root = tempDir('dugong-secret-local-');
        const repoDir = join(root, 'repo');
        const baseDir = join(root, 'secrets-store');
        mkdirSync(repoDir, { recursive: true });

        const secretValue = 'super-sensitive-db-password-!@#$%^&*()_+\nsecond-line';
        const bound = await bindSecret({
            name: 'DATABASE_URL',
            repoRoot: repoDir,
            binding: { source: 'local', value: secretValue },
            baseDir
        });

        expect(bound.source).toBe('local');
        expect(bound.scope).toBe('repo');
        expect(bound.sourceDetail).toBe('local vault');
        expect(JSON.stringify(bound)).not.toContain(secretValue);

        const bindingsPath = join(baseDir, 'bindings.json');
        const vaultPath = join(baseDir, 'vault.json');
        const keyPath = join(baseDir, 'vault.key');
        expect(existsSync(bindingsPath)).toBe(true);
        expect(existsSync(vaultPath)).toBe(true);
        expect(existsSync(keyPath)).toBe(true);

        if (process.platform !== 'win32') {
            expect(statSync(baseDir).mode & 0o777).toBe(0o700);
            expect(statSync(bindingsPath).mode & 0o777).toBe(0o600);
            expect(statSync(vaultPath).mode & 0o777).toBe(0o600);
            expect(statSync(keyPath).mode & 0o777).toBe(0o600);
        }

        // Plaintext secret MUST NOT exist on disk in bindings.json, vault.json, or repo/.env.
        expect(readFileSync(bindingsPath, 'utf8')).not.toContain(secretValue);
        expect(readFileSync(vaultPath, 'utf8')).not.toContain(secretValue);
        expect(existsSync(join(repoDir, '.env'))).toBe(false);

        const resolved = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'DATABASE_URL', required: true }],
            baseDir
        });

        expect(resolved.env).toEqual({ DATABASE_URL: secretValue });
        expect(resolved.statuses).toEqual([
            expect.objectContaining({
                name: 'DATABASE_URL',
                required: true,
                status: 'ready',
                source: 'local',
                scope: 'repo'
            })
        ]);
        expect(existsSync(join(repoDir, '.env'))).toBe(false);

        // Unbinding deletes both binding and encrypted vault entry.
        const removed = await unbindSecret({ name: 'DATABASE_URL', repoRoot: repoDir, baseDir });
        expect(removed.removed).toBe(true);
        const vaultAfter = JSON.parse(readFileSync(vaultPath, 'utf8')) as { scopes: Record<string, unknown> };
        expect(Object.keys(vaultAfter.scopes)).toHaveLength(0);
    });

    it('resolves 1Password bindings with op:// validation, optional --account, and strict 45s timeout', async () => {
        const root = tempDir('dugong-secret-op-');
        const repoDir = join(root, 'repo');
        const baseDir = join(root, 'secrets');
        mkdirSync(repoDir, { recursive: true });

        await expect(
            bindSecret({
                name: 'STRIPE_KEY',
                repoRoot: repoDir,
                binding: { source: 'onepassword', ref: 'https://not-op-ref' },
                baseDir
            })
        ).rejects.toThrow('op://');

        await expect(
            bindSecret({
                name: 'STRIPE_KEY',
                repoRoot: repoDir,
                binding: { source: 'onepassword', ref: 'op://vault/item/field', account: '--evil-flag' },
                baseDir
            })
        ).rejects.toThrow('must not start with "-"');

        await bindSecret({
            name: 'STRIPE_KEY',
            repoRoot: repoDir,
            binding: { source: 'onepassword', ref: 'op://Engineering/Stripe/api_key', account: 'team.1password.com' },
            baseDir
        });

        const calls: Array<{ command: string; args: readonly string[]; timeoutMs: number }> = [];
        const resolved = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'STRIPE_KEY', required: true }],
            baseDir,
            execCommand: async (command, args, options) => {
                calls.push({ command, args, timeoutMs: options.timeoutMs });
                return { stdout: 'sk_live_from_1password', stderr: '' };
            }
        });

        expect(calls).toEqual([
            {
                command: 'op',
                args: ['read', '--no-newline', '--account', 'team.1password.com', 'op://Engineering/Stripe/api_key'],
                timeoutMs: 45_000
            }
        ]);
        expect(resolved.env).toEqual({ STRIPE_KEY: 'sk_live_from_1password' });
        expect(resolved.statuses[0]).toMatchObject({
            name: 'STRIPE_KEY',
            status: 'ready',
            source: 'onepassword',
            scope: 'repo'
        });

        // Timeout reports a precise 45s timeout error without leaking values.
        const timedOut = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'STRIPE_KEY', required: true }],
            baseDir,
            bypassCache: true,
            execCommand: async () => {
                const err = new Error('timed out') as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals };
                err.killed = true;
                err.signal = 'SIGTERM';
                throw err;
            }
        });

        expect(timedOut.env).toEqual({});
        expect(timedOut.statuses[0]).toMatchObject({
            name: 'STRIPE_KEY',
            status: 'failed',
            source: 'onepassword'
        });
        expect(timedOut.statuses[0].error).toContain('45s');
    });

    it('resolves AWS Secrets Manager bindings with region, profile, jsonKey extraction, and strict 20s timeout', async () => {
        const root = tempDir('dugong-secret-aws-');
        const repoDir = join(root, 'repo');
        const baseDir = join(root, 'secrets');
        mkdirSync(repoDir, { recursive: true });

        await bindSecret({
            name: 'DB_PASSWORD',
            repoRoot: repoDir,
            binding: {
                source: 'aws',
                secretId: 'prod/app/db',
                region: 'us-west-2',
                profile: 'prod-readonly',
                jsonKey: 'password'
            },
            baseDir
        });

        const calls: Array<{ command: string; args: readonly string[]; timeoutMs: number }> = [];
        const resolved = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'DB_PASSWORD', required: true }],
            baseDir,
            execCommand: async (command, args, options) => {
                calls.push({ command, args, timeoutMs: options.timeoutMs });
                return { stdout: '{"username":"app","password":"aws-secret-password-42"}\n', stderr: '' };
            }
        });

        expect(calls).toEqual([
            {
                command: 'aws',
                args: [
                    'secretsmanager',
                    'get-secret-value',
                    '--secret-id',
                    'prod/app/db',
                    '--query',
                    'SecretString',
                    '--output',
                    'text',
                    '--region',
                    'us-west-2',
                    '--profile',
                    'prod-readonly'
                ],
                timeoutMs: 20_000
            }
        ]);
        expect(resolved.env).toEqual({ DB_PASSWORD: 'aws-secret-password-42' });
        expect(resolved.statuses[0]).toMatchObject({
            name: 'DB_PASSWORD',
            status: 'ready',
            source: 'aws'
        });

        // Missing jsonKey reports safe error WITHOUT leaking raw JSON secret payload.
        await bindSecret({
            name: 'MISSING_JSON_KEY',
            repoRoot: repoDir,
            binding: { source: 'aws', secretId: 'prod/app/db', jsonKey: 'nonexistent' },
            baseDir
        });

        const missingKey = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'MISSING_JSON_KEY', required: true }],
            baseDir,
            bypassCache: true,
            execCommand: async () => ({
                stdout: '{"password":"do-not-leak-me"}\n',
                stderr: ''
            })
        });
        expect(missingKey.env).toEqual({});
        expect(missingKey.statuses[0].status).toBe('failed');
        expect(missingKey.statuses[0].error).toContain('nonexistent');
        expect(missingKey.statuses[0].error).not.toContain('do-not-leak-me');

        // Timeout reports a precise 20s timeout error.
        const timedOut = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'DB_PASSWORD', required: true }],
            baseDir,
            bypassCache: true,
            execCommand: async () => {
                const err = new Error('timeout') as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals };
                err.killed = true;
                err.signal = 'SIGTERM';
                throw err;
            }
        });
        expect(timedOut.statuses[0].status).toBe('failed');
        expect(timedOut.statuses[0].error).toContain('20s');
    });

    it('caches successful resolutions within TTL, deduplicates concurrent lookups, and supports bypassCache', async () => {
        const root = tempDir('dugong-secret-cache-');
        const repoDir = join(root, 'repo');
        const baseDir = join(root, 'secrets');
        mkdirSync(repoDir, { recursive: true });

        await bindSecret({
            name: 'API_TOKEN',
            repoRoot: repoDir,
            binding: { source: 'onepassword', ref: 'op://Dev/API/token' },
            baseDir
        });

        let clockMs = 1_770_000_000_000;
        let callCount = 0;
        let releaseFirstCall!: () => void;
        const firstCallGate = new Promise<void>((resolvePromise) => {
            releaseFirstCall = resolvePromise;
        });

        const execCommand = vi.fn(async () => {
            callCount += 1;
            if (callCount === 1) {
                await firstCallGate;
            }
            return { stdout: `token-v${callCount}`, stderr: '' };
        });

        // Two concurrent resolutions share one in-flight provider invocation.
        const p1 = resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'API_TOKEN', required: true }],
            baseDir,
            execCommand,
            now: () => clockMs
        });
        const p2 = resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'API_TOKEN', required: true }],
            baseDir,
            execCommand,
            now: () => clockMs
        });
        releaseFirstCall();
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(execCommand).toHaveBeenCalledTimes(1);
        expect(r1.env.API_TOKEN).toBe('token-v1');
        expect(r2.env.API_TOKEN).toBe('token-v1');

        // Within 60s TTL -> memory cache hit, no CLI call.
        clockMs += 30_000;
        const rCached = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'API_TOKEN', required: true }],
            baseDir,
            execCommand,
            now: () => clockMs
        });
        expect(execCommand).toHaveBeenCalledTimes(1);
        expect(rCached.env.API_TOKEN).toBe('token-v1');
        expect(rCached.statuses[0].cached).toBe(true);

        // bypassCache: true forces a real end-to-end refresh even inside TTL.
        const rBypass = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'API_TOKEN', required: true }],
            baseDir,
            bypassCache: true,
            execCommand,
            now: () => clockMs
        });
        expect(execCommand).toHaveBeenCalledTimes(2);
        expect(rBypass.env.API_TOKEN).toBe('token-v2');
        expect(rBypass.statuses[0].cached).toBe(false);

        // Past 60s TTL -> cache expires and refreshes automatically.
        clockMs += 61_000;
        const rExpired = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'API_TOKEN', required: true }],
            baseDir,
            execCommand,
            now: () => clockMs
        });
        expect(execCommand).toHaveBeenCalledTimes(3);
        expect(rExpired.env.API_TOKEN).toBe('token-v3');
    });

    it('uses execFile without shell interpretation to prevent command injection', async () => {
        if (process.platform === 'win32') {
            expect(true).toBe(true);
            return;
        }
        const root = tempDir('dugong-secret-no-shell-');
        const repoDir = join(root, 'repo');
        const baseDir = join(root, 'secrets');
        const binDir = join(root, 'bin');
        const markerFile = join(root, 'pwned');
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(binDir, { recursive: true });

        // Fake `op` executable prints its last argument verbatim so we verify literal argv passing.
        const fakeOpPath = join(binDir, 'op');
        writeFileSync(
            fakeOpPath,
            '#!/bin/sh\nprintf "arg:%s" "$3"\n',
            { mode: 0o755 }
        );
        chmodSync(fakeOpPath, 0o755);
        setEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`);

        const hostileRef = `op://vault/item/$(touch ${markerFile});touch ${markerFile}`;
        await bindSecret({
            name: 'INJECTION_TEST',
            repoRoot: repoDir,
            binding: { source: 'onepassword', ref: hostileRef },
            baseDir
        });

        const resolved = await resolveProjectSecrets({
            repoRoot: repoDir,
            secretSpecs: [{ name: 'INJECTION_TEST', required: true }],
            baseDir
        });

        expect(existsSync(markerFile)).toBe(false);
        expect(resolved.env.INJECTION_TEST).toBe(`arg:${hostileRef}`);
        expect(existsSync(join(repoDir, '.env'))).toBe(false);
    });

    it('resolves repo bindings from linked worktrees, falls back to global, and isolates partial failures', async () => {
        const root = tempDir('dugong-secret-wt-scope-');
        const repoDir = join(root, 'main-repo');
        const wtDir = join(root, 'main-repo-worktrees', 'wt-1');
        const baseDir = join(root, 'secrets');
        mkdirSync(repoDir, { recursive: true });
        git(repoDir, ['init']);
        git(repoDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
        writeFileSync(join(repoDir, 'README.md'), 'hello\n');
        git(repoDir, ['add', '.']);
        git(repoDir, ['commit', '-m', 'init']);
        mkdirSync(join(root, 'main-repo-worktrees'), { recursive: true });
        git(repoDir, ['worktree', 'add', '-b', 'feat-wt', wtDir]);

        expect(await resolvePrimaryRepoKey(wtDir)).toBe(await resolvePrimaryRepoKey(repoDir));

        await bindSecret({
            name: 'GLOBAL_TOKEN',
            global: true,
            binding: { source: 'local', value: 'global-val-1' },
            baseDir
        });
        await bindSecret({
            name: 'REPO_TOKEN',
            repoRoot: repoDir,
            binding: { source: 'local', value: 'repo-val-2' },
            baseDir
        });
        await bindSecret({
            name: 'BROKEN_TOKEN',
            repoRoot: repoDir,
            binding: { source: 'onepassword', ref: 'op://vault/item/missing' },
            baseDir
        });

        const resolved = await resolveProjectSecrets({
            repoRoot: wtDir,
            secretSpecs: [
                { name: 'GLOBAL_TOKEN', required: true },
                { name: 'REPO_TOKEN', required: true },
                { name: 'OPTIONAL_MISSING', required: false },
                { name: 'BROKEN_TOKEN', required: false }
            ],
            baseDir,
            execCommand: async () => {
                const err = new Error('exit 1') as NodeJS.ErrnoException & { stderr?: string };
                err.stderr = 'item not found; leaked repo-val-2';
                throw err;
            }
        });

        expect(resolved.env).toEqual({
            GLOBAL_TOKEN: 'global-val-1',
            REPO_TOKEN: 'repo-val-2'
        });
        expect(resolved.statuses.map((item) => [item.name, item.status, item.scope])).toEqual([
            ['GLOBAL_TOKEN', 'ready', 'global'],
            ['REPO_TOKEN', 'ready', 'repo'],
            ['OPTIONAL_MISSING', 'missing', undefined],
            ['BROKEN_TOKEN', 'failed', 'repo']
        ]);
        // Even if a provider error echoed another resolved secret, it must be redacted.
        expect(resolved.statuses[3].error).not.toContain('repo-val-2');
        expect(resolved.statuses[3].error).toContain('[REDACTED]');

        const listed = await listProjectSecrets({
            repoRoot: wtDir,
            secretSpecs: [
                { name: 'GLOBAL_TOKEN', required: true },
                { name: 'OPTIONAL_MISSING', required: false }
            ],
            baseDir
        });
        expect(basename(listed.repoRoot ?? '')).toBe('main-repo');
        expect(listed.entries.find((e) => e.name === 'GLOBAL_TOKEN')).toMatchObject({
            declared: true,
            bound: true,
            scope: 'global',
            source: 'local'
        });
        expect(listed.entries.find((e) => e.name === 'OPTIONAL_MISSING')).toMatchObject({
            declared: true,
            bound: false
        });
        expect(listed.entries.find((e) => e.name === 'REPO_TOKEN')).toMatchObject({
            declared: false,
            bound: true,
            scope: 'repo'
        });
    });

    it('redacts secret values cleanly including overlapping substrings, regex metacharacters, and JSON-escaped newlines', () => {
        const longSecret = 'sk_live_$1[abc]+*?(secret)';
        const shortSecret = 'secret';
        const multiline = 'line1\nline2';
        const input = `err: ${longSecret} and ${shortSecret} and ${JSON.stringify(multiline)}`;

        const redacted = redactSecrets(input, [shortSecret, longSecret, multiline, '']);
        expect(redacted).not.toContain(longSecret);
        expect(redacted).not.toContain(shortSecret);
        expect(redacted).not.toContain('line1\\nline2');
        expect(redacted).toBe('err: [REDACTED] and [REDACTED] and "[REDACTED]"');
    });
});
