import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSecretCache } from '@/runner/secretResolver';
import { resolveCommand } from './registry';
import { secretsCommand } from './secrets';

function stripAnsi(value: string): string {
    return value.replace(/\u001B\[[0-9;]*m/g, '');
}

class ExitSignal extends Error {
    constructor(readonly code: number) {
        super(`process.exit(${code})`);
    }
}

describe('dugong secrets CLI command', () => {
    let root: string;
    let dugongHome: string;
    let repoDir: string;
    let binDir: string;
    const savedEnv = new Map<string, string | undefined>();
    const originalStdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');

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

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'dugong-secrets-cli-'));
        dugongHome = join(root, 'home');
        repoDir = join(root, 'repo');
        binDir = join(root, 'bin');
        mkdirSync(dugongHome, { recursive: true });
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(binDir, { recursive: true });

        setEnv('DUGONG_HOME', dugongHome);
        setEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`);
    });

    afterEach(() => {
        clearSecretCache();
        vi.restoreAllMocks();
        if (originalStdinDescriptor) {
            Object.defineProperty(process, 'stdin', originalStdinDescriptor);
        }
        for (const [key, value] of savedEnv.entries()) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        savedEnv.clear();
        rmSync(root, { recursive: true, force: true });
    });

    async function runSecretsCli(
        commandArgs: string[],
        options?: { stdinText?: string }
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
        const outLines: string[] = [];
        const errLines: string[] = [];
        let exitCode = 0;

        vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
            outLines.push(args.map(String).join(' '));
        });
        vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            errLines.push(args.map(String).join(' '));
        });
        vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
            throw new ExitSignal(typeof code === 'number' ? code : Number(code ?? 0));
        });

        if (options?.stdinText !== undefined) {
            Object.defineProperty(process, 'stdin', {
                configurable: true,
                value: Readable.from([options.stdinText])
            });
        }

        try {
            await secretsCommand.run({
                args: ['secrets', ...commandArgs],
                subcommand: 'secrets',
                commandArgs
            });
        } catch (error) {
            if (error instanceof ExitSignal) {
                exitCode = error.code;
            } else {
                throw error;
            }
        } finally {
            vi.restoreAllMocks();
            if (originalStdinDescriptor) {
                Object.defineProperty(process, 'stdin', originalStdinDescriptor);
            }
        }

        return {
            exitCode,
            stdout: stripAnsi(outLines.join('\n')),
            stderr: stripAnsi(errLines.join('\n'))
        };
    }

    function writeFakeCli(name: string, scriptBody: string): void {
        const filePath = join(binDir, name);
        writeFileSync(filePath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
        chmodSync(filePath, 0o755);
    }

    it('registers secrets command in CLI registry', () => {
        const resolved = resolveCommand(['secrets', 'check', '--json']);
        expect(resolved.command.name).toBe('secrets');
        expect(resolved.context.commandArgs).toEqual(['check', '--json']);
    });

    it('supports list, bind (--local-stdin, --onepassword, --aws), check, and unbind without ever leaking plaintext values', async () => {
        writeFileSync(
            join(repoDir, 'dugong.yaml'),
            [
                'secrets:',
                '  - LOCAL_TOKEN',
                '  - name: OP_API_KEY',
                '    required: true',
                '    description: 1Password API token',
                '  - name: AWS_DB_PASS',
                '    required: true',
                '  - name: OPTIONAL_WEBHOOK',
                '    required: false'
            ].join('\n')
        );

        const localPlaintext = 'local-secret-plaintext-9911';
        const opPlaintext = 'op-secret-plaintext-8822';
        const awsPlaintext = 'aws-secret-plaintext-7733';

        writeFakeCli('op', `printf '%s' '${opPlaintext}'`);
        writeFakeCli('aws', `printf '{"pw":"%s"}\\n' '${awsPlaintext}'`);

        // 1. Initial check fails with exit code 1 because required secrets are missing.
        const initialCheck = await runSecretsCli(['check', '--repo', repoDir, '--json']);
        expect(initialCheck.exitCode).toBe(1);
        const initialJson = JSON.parse(initialCheck.stdout) as {
            ok: boolean;
            missing: number;
            requiredFailed: number;
            statuses: Array<{ name: string; status: string }>;
        };
        expect(initialJson.ok).toBe(false);
        expect(initialJson.missing).toBe(4);
        expect(initialJson.requiredFailed).toBe(3);

        // 2. Bind local via stdin, 1Password, and AWS.
        const bindLocal = await runSecretsCli(['bind', 'LOCAL_TOKEN', '--local-stdin', '--repo', repoDir, '--json'], {
            stdinText: `${localPlaintext}\n`
        });
        expect(bindLocal.exitCode).toBe(0);
        expect(bindLocal.stdout).not.toContain(localPlaintext);
        expect(JSON.parse(bindLocal.stdout)).toMatchObject({
            name: 'LOCAL_TOKEN',
            source: 'local',
            scope: 'repo'
        });

        const bindOp = await runSecretsCli([
            'bind',
            'OP_API_KEY',
            '--onepassword',
            'op://Dev/App/api_key',
            '--account',
            'my-team',
            '--repo',
            repoDir,
            '--json'
        ]);
        expect(bindOp.exitCode).toBe(0);
        expect(JSON.parse(bindOp.stdout)).toMatchObject({
            name: 'OP_API_KEY',
            source: 'onepassword',
            sourceDetail: 'op://Dev/App/api_key (account: my-team)'
        });

        const bindAws = await runSecretsCli([
            'bind',
            'AWS_DB_PASS',
            '--aws',
            'prod/db',
            '--region',
            'us-east-1',
            '--profile',
            'dev',
            '--json-key',
            'pw',
            '--repo',
            repoDir,
            '--json'
        ]);
        expect(bindAws.exitCode).toBe(0);
        expect(JSON.parse(bindAws.stdout)).toMatchObject({
            name: 'AWS_DB_PASS',
            source: 'aws'
        });

        // 3. `list` shows declared secrets and binding sources, never values.
        const listed = await runSecretsCli(['list', '--repo', repoDir, '--json']);
        expect(listed.exitCode).toBe(0);
        expect(listed.stdout).not.toContain(localPlaintext);
        expect(listed.stdout).not.toContain(opPlaintext);
        expect(listed.stdout).not.toContain(awsPlaintext);
        const listJson = JSON.parse(listed.stdout) as {
            entries: Array<{ name: string; bound: boolean; source?: string }>;
        };
        expect(listJson.entries.find((e) => e.name === 'LOCAL_TOKEN')).toMatchObject({ bound: true, source: 'local' });
        expect(listJson.entries.find((e) => e.name === 'OP_API_KEY')).toMatchObject({ bound: true, source: 'onepassword' });
        expect(listJson.entries.find((e) => e.name === 'AWS_DB_PASS')).toMatchObject({ bound: true, source: 'aws' });
        expect(listJson.entries.find((e) => e.name === 'OPTIONAL_WEBHOOK')).toMatchObject({ bound: false });

        // 4. `check` passes (exit 0) when all required secrets are ready (optional missing is allowed).
        const checkJsonRes = await runSecretsCli(['check', '--repo', repoDir, '--json']);
        expect(checkJsonRes.exitCode).toBe(0);
        expect(checkJsonRes.stdout).not.toContain(localPlaintext);
        expect(checkJsonRes.stdout).not.toContain(opPlaintext);
        expect(checkJsonRes.stdout).not.toContain(awsPlaintext);
        const checkJson = JSON.parse(checkJsonRes.stdout) as {
            ok: boolean;
            ready: number;
            missing: number;
            failed: number;
            requiredFailed: number;
        };
        expect(checkJson).toMatchObject({
            ok: true,
            ready: 3,
            missing: 1,
            failed: 0,
            requiredFailed: 0
        });

        // Text mode also shows READY / MISSING and never leaks plaintext values.
        const checkTextRes = await runSecretsCli(['check', '--repo', repoDir]);
        expect(checkTextRes.exitCode).toBe(0);
        expect(checkTextRes.stdout).toContain('READY');
        expect(checkTextRes.stdout).toContain('MISSING');
        expect(checkTextRes.stdout).not.toContain(localPlaintext);
        expect(checkTextRes.stdout).not.toContain(opPlaintext);
        expect(checkTextRes.stdout).not.toContain(awsPlaintext);

        // 5. Simulate `op` failure -> `check` bypasses cache and fails with exit 1 + exact CLI error.
        writeFakeCli('op', 'echo "1Password session expired" >&2; exit 1');
        const failedCheck = await runSecretsCli(['check', '--repo', repoDir, '--json']);
        expect(failedCheck.exitCode).toBe(1);
        expect(failedCheck.stdout).toContain('1Password session expired');
        expect(failedCheck.stdout).not.toContain(localPlaintext);
        expect(failedCheck.stdout).not.toContain(awsPlaintext);

        // 6. Unbind LOCAL_TOKEN and confirm removal.
        const unbound = await runSecretsCli(['unbind', 'LOCAL_TOKEN', '--repo', repoDir, '--json']);
        expect(unbound.exitCode).toBe(0);
        expect(JSON.parse(unbound.stdout)).toMatchObject({
            ok: true,
            name: 'LOCAL_TOKEN',
            removed: true
        });
        expect(existsSync(join(repoDir, '.env'))).toBe(false);
        expect(readFileSync(join(dugongHome, 'secrets', 'vault.json'), 'utf8')).not.toContain(localPlaintext);
    });

    it('rejects invalid CLI options, conflicting provider flags, and empty --local-stdin input', async () => {
        const conflict = await runSecretsCli([
            'bind',
            'API_KEY',
            '--onepassword',
            'op://v/i/f',
            '--aws',
            'my-secret',
            '--repo',
            repoDir
        ]);
        expect(conflict.exitCode).toBe(1);
        expect(conflict.stderr).toContain('Specify exactly one source');

        const badAccount = await runSecretsCli([
            'bind',
            'API_KEY',
            '--aws',
            'my-secret',
            '--account',
            'op-acct',
            '--repo',
            repoDir
        ]);
        expect(badAccount.exitCode).toBe(1);
        expect(badAccount.stderr).toContain('--account can only be used with --onepassword');

        const emptyStdin = await runSecretsCli(['bind', 'API_KEY', '--local-stdin', '--repo', repoDir], {
            stdinText: '\n'
        });
        expect(emptyStdin.exitCode).toBe(1);
        expect(emptyStdin.stderr).toContain('empty secret value');
    });
});
