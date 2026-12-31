import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { afterEach, describe, expect, it } from 'vitest';
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { buildReadOnlyGitArgs, registerGitHandlers } from './git';

type RegisteredHandler = (data: unknown) => Promise<unknown>;

function resolveRealGitBinary(pathEnv: string | undefined): string {
    return execFileSync('which', ['git'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: pathEnv }
    }).trim();
}

describe('git RPC handlers (--no-optional-locks)', () => {
    const temps: string[] = [];
    const originalPath = process.env.PATH;

    afterEach(() => {
        process.env.PATH = originalPath;
        for (const dir of temps.splice(0)) {
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // best-effort cleanup
            }
        }
    });

    function tempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        temps.push(dir);
        return dir;
    }

    function git(cwd: string, args: string[]): void {
        execFileSync(resolveRealGitBinary(originalPath), args, {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...process.env,
                PATH: originalPath,
                GIT_AUTHOR_NAME: 'test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'test',
                GIT_COMMITTER_EMAIL: 'test@example.com'
            }
        });
    }

    function installGitRecorder(): string {
        const binDir = tempDir('dugong-git-shim-');
        const logFile = join(binDir, 'git-args.log');
        const realGit = resolveRealGitBinary(originalPath);
        const shimPath = join(binDir, 'git');
        writeFileSync(
            shimPath,
            `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`,
            'utf8'
        );
        chmodSync(shimPath, 0o755);
        process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;
        return logFile;
    }

    it('prepends --no-optional-locks before -c global args without duplicating it', () => {
        expect(buildReadOnlyGitArgs(['-c', 'core.quotePath=false', 'status', '--porcelain']))
            .toEqual(['--no-optional-locks', '-c', 'core.quotePath=false', 'status', '--porcelain']);
        expect(buildReadOnlyGitArgs(['--no-optional-locks', 'diff', '--numstat']))
            .toEqual(['--no-optional-locks', 'diff', '--numstat']);
    });

    it('injects --no-optional-locks for status and diff RPCs and succeeds while index.lock exists', async () => {
        const repo = tempDir('dugong-git-rpc-');
        git(repo, ['init']);
        writeFileSync(join(repo, 'app.txt'), 'line1\n');
        git(repo, ['add', 'app.txt']);
        git(repo, ['commit', '-m', 'init']);
        writeFileSync(join(repo, 'app.txt'), 'line1\nline2\n');

        // Simulate a concurrent git writer holding `.git/index.lock`.
        writeFileSync(join(repo, '.git', 'index.lock'), '');

        const handlers = new Map<string, RegisteredHandler>();
        const manager = {
            registerHandler: (method: string, handler: RegisteredHandler) => {
                handlers.set(method, handler);
            }
        } as unknown as RpcHandlerManager;
        registerGitHandlers(manager, repo);

        const logFile = installGitRecorder();

        const statusRes = await handlers.get(RPC_METHODS.GitStatus)?.({}) as { success: boolean; stdout?: string };
        expect(statusRes.success).toBe(true);
        expect(statusRes.stdout).toContain('app.txt');

        const numstatRes = await handlers.get(RPC_METHODS.GitDiffNumstat)?.({ staged: false }) as { success: boolean; stdout?: string };
        expect(numstatRes.success).toBe(true);
        expect(numstatRes.stdout).toContain('app.txt');

        const fileDiffRes = await handlers.get(RPC_METHODS.GitDiffFile)?.({ filePath: 'app.txt', staged: false }) as { success: boolean; stdout?: string };
        expect(fileDiffRes.success).toBe(true);
        expect(fileDiffRes.stdout).toContain('+line2');

        const stagedDiffRes = await handlers.get(RPC_METHODS.GitDiffNumstat)?.({ staged: true }) as { success: boolean };
        expect(stagedDiffRes.success).toBe(true);

        const lines = readFileSync(logFile, 'utf8').trim().split('\n');
        expect(lines).toHaveLength(4);
        for (const line of lines) {
            expect(line.startsWith('--no-optional-locks ')).toBe(true);
        }
        expect(lines[0]).toContain('status --porcelain=v2');
        expect(lines[1]).toContain('diff --numstat');
        expect(lines[2]).toContain('diff --no-ext-diff -- app.txt');
        expect(lines[3]).toContain('diff --cached --numstat');
    });
});
