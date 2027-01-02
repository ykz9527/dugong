import { execFileSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/ui/logger';
import { bindSecret, clearSecretCache } from './secretResolver';
import { createWorktree, removeWorktree, teardownWorktree, worktreeDirtyFileCount } from './worktree';
import {
    initializeWorktreeSetup,
    loadDugongConfig,
    runWorktreeArchiveHook,
    unlinkSharedDirectorySymlinks
} from './worktreeSetup';

describe('worktree declarative setup (.worktreeinclude + dugong.yaml)', () => {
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

    afterEach(() => {
        clearSecretCache();
        vi.restoreAllMocks();
        for (const [key, value] of savedEnv.entries()) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        savedEnv.clear();

        for (const dir of temps.splice(0)) {
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // Best-effort temp cleanup.
            }
        }
    });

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

    function makeRepo(options?: { gitignore?: string; dugongYaml?: string; include?: string }): string {
        const repo = tempDir('dugong-wt-setup-');
        temps.push(join(repo, '..', `${basename(repo)}-worktrees`));
        git(repo, ['init']);
        git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
        writeFileSync(join(repo, 'README.md'), 'init\n');
        if (options?.gitignore !== undefined) {
            writeFileSync(join(repo, '.gitignore'), options.gitignore);
        }
        if (options?.dugongYaml !== undefined) {
            writeFileSync(join(repo, 'dugong.yaml'), options.dugongYaml);
        }
        if (options?.include !== undefined) {
            writeFileSync(join(repo, '.worktreeinclude'), options.include);
        }
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'init']);
        return repo;
    }

    function addRawWorktree(repo: string, name: string): { path: string; branch: string } {
        const worktreesRoot = join(repo, '..', `${basename(repo)}-worktrees`);
        mkdirSync(worktreesRoot, { recursive: true });
        const wtPath = join(worktreesRoot, name);
        const branch = `dugong-${name}`;
        git(repo, ['worktree', 'add', '-b', branch, wtPath]);
        return { path: wtPath, branch };
    }

    describe('dugong.yaml safe parsing', () => {
        it('returns null silently when dugong.yaml is absent or empty/comments-only', async () => {
            const dir = tempDir('dugong-yaml-empty-');
            expect(await loadDugongConfig(dir)).toBeNull();

            writeFileSync(join(dir, 'dugong.yaml'), '# just a comment\n\n');
            expect(await loadDugongConfig(dir)).toBeNull();
        });

        it('parses valid fields, normalizes sharedDirectories, and ignores unknown keys', async () => {
            const dir = tempDir('dugong-yaml-valid-');
            writeFileSync(
                join(dir, 'dugong.yaml'),
                [
                    'scripts:',
                    '  setup: |',
                    '    echo setup',
                    '  archive: echo archive',
                    'setupAgentStartupPolicy: wait-for-setup',
                    'unknownTopKey:',
                    '  nested: true',
                    'worktree:',
                    '  sharedDirectories:',
                    '    - ./.cache/',
                    '    - packages\\web\\.turbo\\',
                    '    - .cache',
                    '    - ../escape',
                    '    - /etc/passwd',
                    '    - .git/objects',
                    '    - bad//segment',
                    '    - ok/./bad'
                ].join('\n')
            );

            const config = await loadDugongConfig(dir);
            expect(config).toEqual({
                scripts: {
                    setup: 'echo setup',
                    archive: 'echo archive'
                },
                setupAgentStartupPolicy: 'wait-for-setup',
                worktree: {
                    sharedDirectories: ['.cache', 'packages/web/.turbo']
                }
            });
        });

        it('rejects duplicate mapping keys at top level and nested levels', async () => {
            const dir = tempDir('dugong-yaml-dup-');
            writeFileSync(
                join(dir, 'dugong.yaml'),
                ['setupAgentStartupPolicy: start-immediately', 'setupAgentStartupPolicy: wait-for-setup'].join('\n')
            );
            expect(await loadDugongConfig(dir)).toBeNull();

            writeFileSync(
                join(dir, 'dugong.yaml'),
                ['scripts:', '  setup: echo one', '  setup: echo two'].join('\n')
            );
            expect(await loadDugongConfig(dir)).toBeNull();
        });

        it('rejects files exceeding 256 KiB (ASCII and multi-byte UTF-8)', async () => {
            const dir = tempDir('dugong-yaml-256k-');
            const overAscii = `scripts:\n  setup: "${'a'.repeat(256 * 1024)}"\n`;
            writeFileSync(join(dir, 'dugong.yaml'), overAscii);
            expect(await loadDugongConfig(dir)).toBeNull();

            // 90,000 3-byte UTF-8 chars = 270,000 bytes (> 262,144) with only 90,000 UTF-16 units.
            const overUtf8 = `# ${'汉'.repeat(90_000)}\nsetupAgentStartupPolicy: wait-for-setup\n`;
            writeFileSync(join(dir, 'dugong.yaml'), overUtf8);
            expect(await loadDugongConfig(dir)).toBeNull();
        });

        it('drops individual string fields exceeding 64 KiB (measured before trim) while preserving valid siblings', async () => {
            const dir = tempDir('dugong-yaml-64k-');
            const paddedSetup = `${' '.repeat(65_537)}echo hi`;
            writeFileSync(
                join(dir, 'dugong.yaml'),
                [
                    'scripts:',
                    `  setup: "${paddedSetup}"`,
                    '  archive: echo kept',
                    'setupAgentStartupPolicy: wait-for-setup'
                ].join('\n')
            );

            const config = await loadDugongConfig(dir);
            expect(config).toEqual({
                scripts: {
                    archive: 'echo kept'
                },
                setupAgentStartupPolicy: 'wait-for-setup'
            });
        });

        it('tolerates invalid individual fields while preserving valid siblings, and rejects non-mapping roots', async () => {
            const dir = tempDir('dugong-yaml-invalid-');
            writeFileSync(
                join(dir, 'dugong.yaml'),
                [
                    'scripts:',
                    '  setup: 12345',
                    '  archive: echo valid',
                    'setupAgentStartupPolicy: invalid-policy',
                    'worktree:',
                    '  sharedDirectories: not-an-array'
                ].join('\n')
            );
            expect(await loadDugongConfig(dir)).toEqual({
                scripts: { archive: 'echo valid' },
                setupAgentStartupPolicy: 'start-immediately'
            });

            writeFileSync(join(dir, 'dugong.yaml'), '- a\n- b\n');
            expect(await loadDugongConfig(dir)).toBeNull();

            writeFileSync(join(dir, 'dugong.yaml'), 'just-a-scalar\n');
            expect(await loadDugongConfig(dir)).toBeNull();

            writeFileSync(join(dir, 'dugong.yaml'), '---\nsetupAgentStartupPolicy: wait-for-setup\n---\nscripts:\n  setup: echo 2\n');
            expect(await loadDugongConfig(dir)).toBeNull();
        });

        it('rejects excessive YAML alias expansion (> 100)', async () => {
            const dir = tempDir('dugong-yaml-alias-');
            writeFileSync(
                join(dir, 'dugong.yaml'),
                [
                    'a: &a [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]',
                    'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]',
                    'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]',
                    'd: [*c, *c]',
                    'setupAgentStartupPolicy: wait-for-setup'
                ].join('\n')
            );
            expect(await loadDugongConfig(dir)).toBeNull();
        });

        it('processes only the first 100 sharedDirectories entries', async () => {
            const dir = tempDir('dugong-yaml-100-');
            const lines = ['worktree:', '  sharedDirectories:'];
            for (let i = 0; i < 100; i += 1) {
                // First 100 entries include duplicates/invalid entries; entry #101 must still be ignored.
                lines.push(i % 2 === 0 ? '    - ../invalid' : `    - .cache-${i}`);
            }
            lines.push('    - .cache-after-100');
            writeFileSync(join(dir, 'dugong.yaml'), `${lines.join('\n')}\n`);

            const config = await loadDugongConfig(dir);
            expect(config?.worktree?.sharedDirectories).toHaveLength(50);
            expect(config?.worktree?.sharedDirectories).not.toContain('.cache-after-100');
        });

        it('rejects dugong.yaml symlink pointing outside the repository root', async () => {
            const outside = tempDir('dugong-yaml-outside-');
            const repo = tempDir('dugong-yaml-repo-');
            writeFileSync(join(outside, 'secret.yaml'), 'setupAgentStartupPolicy: wait-for-setup\n');
            symlinkSync(join(outside, 'secret.yaml'), join(repo, 'dugong.yaml'));
            expect(await loadDugongConfig(repo)).toBeNull();
        });

        it('fails safe without blocking createWorktree when dugong.yaml has syntax errors or duplicate keys', async () => {
            const repo = makeRepo({
                dugongYaml: 'scripts:\n  setup: echo a\n  setup: echo b\n'
            });
            const created = await createWorktree({ basePath: repo, nameHint: 'failsafe-yaml' });
            expect(created.ok).toBe(true);
            if (created.ok) {
                expect(created.setup?.setupOutcome).toBe('skipped');
            }
        });
    });

    describe('.worktreeinclude copy rules and security', () => {
        it('copies gitignored files/dirs and glob matches, skips tracked/unignored, and preserves existing destinations', async () => {
            const repo = makeRepo({
                gitignore: ['.env', '*.local', 'ignored-dir/', 'cache/', 'force-tracked.env'].join('\n'),
                include: [
                    '# local secrets and build artifacts',
                    '',
                    '.env',
                    'ignored-dir/',
                    '**/*.local',
                    'cache/*',
                    '!cache/skip.txt',
                    'README.md',
                    'force-tracked.env',
                    'unignored.txt'
                ].join('\n')
            });

            writeFileSync(join(repo, 'force-tracked.env'), 'TRACKED=1\n');
            git(repo, ['add', '-f', 'force-tracked.env']);
            git(repo, ['commit', '-m', 'force track']);

            // Untracked gitignored files/dirs in primary checkout.
            writeFileSync(join(repo, '.env'), 'SECRET=from-primary\n');
            mkdirSync(join(repo, 'ignored-dir/nested'), { recursive: true });
            writeFileSync(join(repo, 'ignored-dir/nested/data.json'), '{"ok":true}\n');
            mkdirSync(join(repo, 'apps/web'), { recursive: true });
            writeFileSync(join(repo, 'apps/web/dev.local'), 'LOCAL=1\n');
            mkdirSync(join(repo, 'cache'), { recursive: true });
            writeFileSync(join(repo, 'cache/keep.txt'), 'keep\n');
            writeFileSync(join(repo, 'cache/skip.txt'), 'skip\n');
            // Untracked non-ignored file.
            writeFileSync(join(repo, 'unignored.txt'), 'not-ignored\n');
            // Modify tracked files in primary checkout to verify they are NOT copied over worktree tracked files.
            writeFileSync(join(repo, 'README.md'), 'dirty-primary\n');
            writeFileSync(join(repo, 'force-tracked.env'), 'DIRTY_TRACKED=1\n');

            const wt = addRawWorktree(repo, 'inc-copy');
            // Pre-create one ignored file in worktree to verify existing destinations are not overwritten.
            writeFileSync(join(wt.path, '.env'), 'PRESERVED=1\n');

            const result = await initializeWorktreeSetup({
                primaryRoot: repo,
                worktreePath: wt.path,
                worktreeName: 'inc-copy',
                branch: wt.branch
            });

            expect(readFileSync(join(wt.path, '.env'), 'utf8')).toBe('PRESERVED=1\n');
            expect(readFileSync(join(wt.path, 'ignored-dir/nested/data.json'), 'utf8')).toBe('{"ok":true}\n');
            expect(readFileSync(join(wt.path, 'apps/web/dev.local'), 'utf8')).toBe('LOCAL=1\n');
            expect(readFileSync(join(wt.path, 'cache/keep.txt'), 'utf8')).toBe('keep\n');
            expect(existsSync(join(wt.path, 'cache/skip.txt'))).toBe(false);
            expect(existsSync(join(wt.path, 'unignored.txt'))).toBe(false);
            expect(readFileSync(join(wt.path, 'README.md'), 'utf8')).toBe('init\n');
            expect(readFileSync(join(wt.path, 'force-tracked.env'), 'utf8')).toBe('TRACKED=1\n');
            expect(result.copiedPaths).toContain('ignored-dir');
            expect(result.copiedPaths).toContain('apps/web/dev.local');
            expect(result.copiedPaths).toContain('cache/keep.txt');
        });

        it('blocks path traversal, absolute paths, and symlink escapes (top-level, nested, and destination)', async () => {
            const outside = tempDir('dugong-outside-');
            const outsideFile = join(outside, 'secret.txt');
            const outsideDir = join(outside, 'out-dir');
            mkdirSync(outsideDir, { recursive: true });
            writeFileSync(outsideFile, 'TOP_SECRET\n');

            const repo = makeRepo({
                gitignore: [
                    '.env',
                    'escape-link',
                    'dir-with-link/',
                    'dst-escape/',
                    'valid.env'
                ].join('\n'),
                include: [
                    '../secret.txt',
                    outsideFile,
                    '.git/config',
                    'escape-link',
                    'dir-with-link',
                    'dst-escape/sub/payload.env',
                    'valid.env'
                ].join('\n')
            });

            writeFileSync(join(repo, 'valid.env'), 'OK=1\n');
            symlinkSync(outsideFile, join(repo, 'escape-link'));
            mkdirSync(join(repo, 'dir-with-link'), { recursive: true });
            writeFileSync(join(repo, 'dir-with-link/safe.txt'), 'safe\n');
            symlinkSync(outsideFile, join(repo, 'dir-with-link/evil-link'));
            mkdirSync(join(repo, 'dst-escape/sub'), { recursive: true });
            writeFileSync(join(repo, 'dst-escape/sub/payload.env'), 'SHOULD_NOT_ESCAPE\n');

            const wt = addRawWorktree(repo, 'sec-check');
            // Plant a symlink inside destination worktree pointing outside.
            symlinkSync(outsideDir, join(wt.path, 'dst-escape'));

            const result = await initializeWorktreeSetup({
                primaryRoot: repo,
                worktreePath: wt.path,
                worktreeName: 'sec-check',
                branch: wt.branch
            });

            expect(result.copiedPaths).toContain('valid.env');
            expect(readFileSync(join(wt.path, 'valid.env'), 'utf8')).toBe('OK=1\n');
            expect(existsSync(join(wt.path, 'escape-link'))).toBe(false);
            expect(readFileSync(join(wt.path, 'dir-with-link/safe.txt'), 'utf8')).toBe('safe\n');
            expect(existsSync(join(wt.path, 'dir-with-link/evil-link'))).toBe(false);
            expect(existsSync(join(outsideDir, 'sub'))).toBe(false);
        });
    });

    describe('worktree.sharedDirectories and safe removal', () => {
        it('links only existing gitignored directories, respects trailing-slash gitignore on teardown, and preserves primary contents', async () => {
            const outside = tempDir('dugong-shared-outside-');
            writeFileSync(join(outside, 'outside.txt'), 'outside\n');

            const repo = makeRepo({
                gitignore: ['.cache/', 'packages/app/.turbo/', 'ignored-file.txt', 'escape-dir'].join('\n'),
                dugongYaml: [
                    'worktree:',
                    '  sharedDirectories:',
                    '    - .cache',
                    '    - packages/app/.turbo',
                    '    - missing-dir',
                    '    - ignored-file.txt',
                    '    - unignored-dir',
                    '    - escape-dir'
                ].join('\n'),
                include: '.cache\n'
            });

            mkdirSync(join(repo, '.cache'), { recursive: true });
            writeFileSync(join(repo, '.cache/artifact.bin'), 'shared-content\n');
            mkdirSync(join(repo, 'packages/app/.turbo'), { recursive: true });
            writeFileSync(join(repo, 'packages/app/.turbo/meta.json'), '{"v":1}\n');
            writeFileSync(join(repo, 'ignored-file.txt'), 'not-a-dir\n');
            mkdirSync(join(repo, 'unignored-dir'), { recursive: true });
            writeFileSync(join(repo, 'unignored-dir/file.txt'), 'nope\n');
            symlinkSync(outside, join(repo, 'escape-dir'));

            const created = await createWorktree({ basePath: repo, nameHint: 'shared-ok' });
            if (!created.ok) throw new Error(created.error);
            const wtPath = created.info.worktreePath;

            expect(created.setup?.sharedDirectories).toEqual(['.cache', 'packages/app/.turbo']);
            // .cache was already linked by sharedDirectories so .worktreeinclude must not re-copy it.
            expect(created.setup?.copiedPaths).toEqual([]);

            expect(lstatSync(join(wtPath, '.cache')).isSymbolicLink()).toBe(true);
            expect(realpathSync(join(wtPath, '.cache'))).toBe(realpathSync(join(repo, '.cache')));
            expect(lstatSync(join(wtPath, 'packages/app/.turbo')).isSymbolicLink()).toBe(true);
            expect(existsSync(join(wtPath, 'missing-dir'))).toBe(false);
            expect(existsSync(join(wtPath, 'ignored-file.txt'))).toBe(false);
            expect(existsSync(join(wtPath, 'unignored-dir'))).toBe(false);
            expect(existsSync(join(wtPath, 'escape-dir'))).toBe(false);

            // Trailing-slash `.cache/` in .gitignore causes git status to list symlink `.cache` as `??`;
            // worktreeDirtyFileCount must treat managed shared symlinks as clean, while still detecting user edits.
            expect(await worktreeDirtyFileCount(wtPath)).toBe(0);
            writeFileSync(join(wtPath, 'packages/app/user-scratch.txt'), 'dirty\n');
            expect(await worktreeDirtyFileCount(wtPath)).toBe(1);
            rmSync(join(wtPath, 'packages/app/user-scratch.txt'));
            expect(await worktreeDirtyFileCount(wtPath)).toBe(0);

            const removed = await teardownWorktree({
                worktreePath: wtPath,
                branch: created.info.branch
            });
            expect(removed).toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(wtPath)).toBe(false);
            // Primary shared directories and their contents MUST remain intact.
            expect(readFileSync(join(repo, '.cache/artifact.bin'), 'utf8')).toBe('shared-content\n');
            expect(readFileSync(join(repo, 'packages/app/.turbo/meta.json'), 'utf8')).toBe('{"v":1}\n');
        });

        it('unlinks shared directory symlinks directly without affecting primary files', async () => {
            const repo = makeRepo({
                gitignore: '.cache\n',
                dugongYaml: 'worktree:\n  sharedDirectories:\n    - .cache\n'
            });
            mkdirSync(join(repo, '.cache'), { recursive: true });
            writeFileSync(join(repo, '.cache/keep.txt'), 'alive\n');

            const created = await createWorktree({ basePath: repo, nameHint: 'unlink-only' });
            if (!created.ok) throw new Error(created.error);
            expect(lstatSync(join(created.info.worktreePath, '.cache')).isSymbolicLink()).toBe(true);

            const unlinked = await unlinkSharedDirectorySymlinks(repo, created.info.worktreePath);
            expect(unlinked).toEqual(['.cache']);
            expect(existsSync(join(created.info.worktreePath, '.cache'))).toBe(false);
            expect(readFileSync(join(repo, '.cache/keep.txt'), 'utf8')).toBe('alive\n');
        });
    });

    describe('scripts.setup and scripts.archive hooks', () => {
        it('injects DUGONG_* env vars, reads setup from new worktree and archive from primary checkout', async () => {
            const logDir = tempDir('dugong-hook-logs-');
            const setupLog = join(logDir, 'setup.log');
            const archiveLog = join(logDir, 'archive.log');

            const repo = makeRepo({
                dugongYaml: [
                    'setupAgentStartupPolicy: wait-for-setup',
                    'scripts:',
                    '  setup: |',
                    `    printf '%s|%s|%s|%s|%s' "$DUGONG_ROOT_PATH" "$DUGONG_WORKTREE_PATH" "$DUGONG_WORKTREE_NAME" "$DUGONG_WORKTREE_BRANCH" "$(pwd)" > "${setupLog}"`,
                    '  archive: |',
                    '    echo old-archive > /dev/null'
                ].join('\n')
            });

            // Mutate primary checkout's dugong.yaml WITHOUT committing so primary != new worktree.
            writeFileSync(
                join(repo, 'dugong.yaml'),
                [
                    'setupAgentStartupPolicy: start-immediately',
                    'scripts:',
                    '  setup: |',
                    `    echo primary-setup-should-not-run > "${setupLog}"`,
                    '  archive: |',
                    `    printf '%s|%s|%s|%s|%s' "$DUGONG_ROOT_PATH" "$DUGONG_WORKTREE_PATH" "$DUGONG_WORKTREE_NAME" "$DUGONG_WORKTREE_BRANCH" "$(pwd)" > "${archiveLog}"`
                ].join('\n')
            );

            const created = await createWorktree({ basePath: repo, nameHint: 'env-check', baseRef: 'main' });
            if (!created.ok) throw new Error(created.error);
            expect(created.setup?.setupPolicy).toBe('wait-for-setup');
            expect(created.setup?.setupOutcome).toBe('succeeded');

            const realRepoPath = realpathSync(repo);
            const realWorktreePath = realpathSync(created.info.worktreePath);

            // Setup ran from new worktree's dugong.yaml and already finished before return.
            const setupRecorded = readFileSync(setupLog, 'utf8').split('|');
            expect(realpathSync(setupRecorded[0])).toBe(realRepoPath);
            expect(realpathSync(setupRecorded[1])).toBe(realWorktreePath);
            expect(setupRecorded[2]).toBe(created.info.name);
            expect(setupRecorded[3]).toBe(created.info.branch);
            expect(realpathSync(setupRecorded[4])).toBe(realWorktreePath);

            // Archive runs from primary checkout's dugong.yaml with cwd = worktreePath.
            const removed = await removeWorktree({
                repoRoot: repo,
                worktreePath: created.info.worktreePath,
                branch: created.info.branch
            });
            expect(removed).toEqual({ ok: true });

            const archiveRecorded = readFileSync(archiveLog, 'utf8').split('|');
            expect(realpathSync(archiveRecorded[0])).toBe(realRepoPath);
            expect(archiveRecorded[1]).toBe(created.info.worktreePath);
            expect(archiveRecorded[2]).toBe(created.info.name);
            expect(archiveRecorded[3]).toBe(created.info.branch);
            expect(archiveRecorded[4]).toBe(realWorktreePath);
        });

        it('enforces set -e by default, rolls back failed wait-for-setup, and honors explicit POSIX shebang flags', async () => {
            const repo = makeRepo({
                dugongYaml: [
                    'setupAgentStartupPolicy: wait-for-setup',
                    'scripts:',
                    '  setup: |',
                    '    touch before.txt',
                    '    false',
                    '    touch after.txt'
                ].join('\n')
            });

            // Direct initializeWorktreeSetup lets us inspect set -e stop point.
            const wt = addRawWorktree(repo, 'set-e-direct');
            const directResult = await initializeWorktreeSetup({
                primaryRoot: repo,
                worktreePath: wt.path,
                worktreeName: 'set-e-direct',
                branch: wt.branch
            });
            expect(directResult.setupOutcome).toBe('failed');
            expect(directResult.setupError).toContain('exit code 1');
            expect(existsSync(join(wt.path, 'before.txt'))).toBe(true);
            expect(existsSync(join(wt.path, 'after.txt'))).toBe(false);

            // createWorktree rolls back failed wait-for-setup cleanly.
            const created = await createWorktree({ basePath: repo, nameHint: 'set-e-rollback' });
            expect(created.ok).toBe(false);
            if (!created.ok) {
                expect(created.error).toContain('exit code 1');
            }

            // Explicit POSIX shebang with +e allows commands after a failure to run.
            const repoShebang = makeRepo({
                dugongYaml: [
                    'setupAgentStartupPolicy: wait-for-setup',
                    'scripts:',
                    '  setup: |',
                    '    #!/bin/bash +e',
                    '    false',
                    '    echo ok > shebang-ran.txt'
                ].join('\n')
            });
            const createdShebang = await createWorktree({ basePath: repoShebang, nameHint: 'shebang-ok' });
            if (!createdShebang.ok) throw new Error(createdShebang.error);
            expect(readFileSync(join(createdShebang.info.worktreePath, 'shebang-ran.txt'), 'utf8').trim()).toBe('ok');
        });

        it('runs start-immediately in background without blocking and without unhandled rejections on failure', async () => {
            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => {
                unhandled.push(reason);
            };
            process.on('unhandledRejection', onUnhandled);

            try {
                const markerDir = tempDir('dugong-bg-marker-');
                const markerFile = join(markerDir, 'done.txt');
                const repo = makeRepo({
                    dugongYaml: [
                        'setupAgentStartupPolicy: start-immediately',
                        'scripts:',
                        '  setup: |',
                        '    sleep 0.15',
                        `    echo bg-done > "${markerFile}"`,
                        '    exit 7'
                    ].join('\n')
                });

                const startedAt = Date.now();
                const created = await createWorktree({ basePath: repo, nameHint: 'bg-setup' });
                const elapsedMs = Date.now() - startedAt;
                if (!created.ok) throw new Error(created.error);

                expect(created.setup?.setupPolicy).toBe('start-immediately');
                expect(created.setup?.setupOutcome).toBe('started-in-background');
                // Returned promptly without blocking on the sleep/exit.
                expect(existsSync(markerFile)).toBe(false);
                expect(elapsedMs).toBeLessThan(1_000);

                const bgResult = await created.setup?.backgroundSetupPromise;
                expect(bgResult?.ok).toBe(false);
                expect(bgResult?.exitCode).toBe(7);
                expect(readFileSync(markerFile, 'utf8').trim()).toBe('bg-done');
                expect(unhandled).toEqual([]);
            } finally {
                process.off('unhandledRejection', onUnhandled);
            }
        });

        it('blocks non-force removal when scripts.archive fails, allows force removal, and skips archive during dirty/probe checks', async () => {
            const markerDir = tempDir('dugong-archive-marker-');
            const archiveHitFile = join(markerDir, 'archive-ran.txt');
            const repo = makeRepo({
                gitignore: '.cache\n',
                dugongYaml: [
                    'worktree:',
                    '  sharedDirectories:',
                    '    - .cache',
                    'scripts:',
                    '  archive: |',
                    `    echo ran >> "${archiveHitFile}"`,
                    '    echo "archive check failed" >&2',
                    '    exit 3'
                ].join('\n')
            });
            mkdirSync(join(repo, '.cache'), { recursive: true });
            writeFileSync(join(repo, '.cache/data.txt'), 'preserve-me\n');

            const created = await createWorktree({ basePath: repo, nameHint: 'archive-fail' });
            if (!created.ok) throw new Error(created.error);
            const wtPath = created.info.worktreePath;

            // Probe must NOT run archive hook.
            expect(await teardownWorktree({ worktreePath: wtPath, probe: true })).toEqual({ outcome: 'clean' });
            expect(existsSync(archiveHitFile)).toBe(false);

            // Dirty worktree must be rejected BEFORE archive hook runs.
            writeFileSync(join(wtPath, 'unsaved.txt'), 'dirty\n');
            expect(await teardownWorktree({ worktreePath: wtPath })).toMatchObject({ outcome: 'dirty', changedFiles: 1 });
            expect(existsSync(archiveHitFile)).toBe(false);
            rmSync(join(wtPath, 'unsaved.txt'));

            // Non-force teardown runs archive hook and blocks deletion on non-zero exit.
            const blocked = await teardownWorktree({ worktreePath: wtPath, branch: created.info.branch });
            expect(blocked.outcome).toBe('error');
            if (blocked.outcome === 'error') {
                expect(blocked.message).toContain('archive check failed');
                expect(blocked.message).toContain('exit code 3');
            }
            expect(existsSync(archiveHitFile)).toBe(true);
            expect(existsSync(wtPath)).toBe(true);

            // Force teardown skips archive hook, safely unlinks shared symlink, and removes worktree.
            const forced = await teardownWorktree({
                worktreePath: wtPath,
                branch: created.info.branch,
                force: true
            });
            expect(forced).toEqual({ outcome: 'removed', branch: 'deleted' });
            expect(existsSync(wtPath)).toBe(false);
            expect(readFileSync(join(repo, '.cache/data.txt'), 'utf8')).toBe('preserve-me\n');
        });

        it('respects DUGONG_WORKTREE_SKIP_HOOKS=1 and DUGONG_WORKTREE_HOOK_TIMEOUT_MS', async () => {
            const markerDir = tempDir('dugong-hook-ctrl-');
            const marker = join(markerDir, 'should-not-exist.txt');
            const repo = makeRepo({
                dugongYaml: [
                    'setupAgentStartupPolicy: wait-for-setup',
                    'scripts:',
                    '  setup: |',
                    `    echo ran > "${marker}"`,
                    '    sleep 5',
                    '  archive: |',
                    '    exit 9'
                ].join('\n')
            });

            // Emergency skip switch bypasses both setup and archive hooks.
            setEnv('DUGONG_WORKTREE_SKIP_HOOKS', '1');
            const skippedCreate = await createWorktree({ basePath: repo, nameHint: 'skip-hooks' });
            if (!skippedCreate.ok) throw new Error(skippedCreate.error);
            expect(skippedCreate.setup?.setupOutcome).toBe('skipped');
            expect(existsSync(marker)).toBe(false);

            const skippedArchive = await runWorktreeArchiveHook({
                primaryRoot: repo,
                worktreePath: skippedCreate.info.worktreePath,
                worktreeName: skippedCreate.info.name,
                branch: skippedCreate.info.branch
            });
            expect(skippedArchive).toEqual({ ok: true, skipped: true });
            expect((await removeWorktree({ repoRoot: repo, worktreePath: skippedCreate.info.worktreePath })).ok).toBe(true);

            // Timeout aborts long-running setup hook cleanly.
            setEnv('DUGONG_WORKTREE_SKIP_HOOKS', undefined);
            setEnv('DUGONG_WORKTREE_HOOK_TIMEOUT_MS', '150');
            const timedOut = await createWorktree({ basePath: repo, nameHint: 'timeout-hook' });
            expect(timedOut.ok).toBe(false);
            if (!timedOut.ok) {
                expect(timedOut.error).toContain('timed out');
            }
        });
    });

    describe('dugong.yaml secrets parsing and in-memory setup injection', () => {
        it('parses string and object secret specs, rejects invalid names, caps at 100, and ignores forbidden plaintext value with warning', async () => {
            const dir = tempDir('dugong-yaml-secrets-');
            const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
            const leakedValue = 'never-put-plaintext-in-dugong-yaml';

            writeFileSync(
                join(dir, 'dugong.yaml'),
                [
                    'secrets:',
                    '  - DATABASE_URL',
                    '  - DATABASE_URL',
                    '  - bad-name',
                    '  - 123_INVALID',
                    '  - lowercase',
                    '  - name: STRIPE_KEY',
                    '    required: false',
                    '    description: Billing API key',
                    `    value: ${leakedValue}`,
                    '  - name: SECOND_KEY',
                    '    required: "not-a-bool"',
                    '  - 42'
                ].join('\n')
            );

            const config = await loadDugongConfig(dir);
            expect(config).toEqual({
                setupAgentStartupPolicy: 'start-immediately',
                secrets: [
                    { name: 'DATABASE_URL', required: true },
                    { name: 'STRIPE_KEY', required: false, description: 'Billing API key' },
                    { name: 'SECOND_KEY', required: true }
                ]
            });
            expect(JSON.stringify(config)).not.toContain(leakedValue);

            const warnText = warnSpy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
            expect(warnText).toContain('密钥值仅在本机绑定，禁止写入 dugong.yaml');
            expect(warnText).not.toContain(leakedValue);

            // Cap at 100 entries (entry #101 must be ignored).
            const lines = ['secrets:'];
            for (let i = 0; i < 100; i += 1) {
                lines.push(i % 2 === 0 ? '  - invalid-name' : `  - SECRET_${i}`);
            }
            lines.push('  - SECRET_AFTER_100');
            writeFileSync(join(dir, 'dugong.yaml'), `${lines.join('\n')}\n`);

            const capped = await loadDugongConfig(dir);
            expect(capped?.secrets).toHaveLength(50);
            expect(capped?.secrets?.some((s) => s.name === 'SECRET_AFTER_100')).toBe(false);
        });

        it('injects resolved secrets into scripts.setup in memory without writing .env and redacts failed setup logs', async () => {
            const logDir = tempDir('dugong-secret-setup-');
            const secretBaseDir = tempDir('dugong-secret-store-');
            const outputPath = join(logDir, 'captured.txt');
            const secretValue = 'setup-only-secret-xyz-9988';

            const repo = makeRepo({
                dugongYaml: [
                    'setupAgentStartupPolicy: wait-for-setup',
                    'secrets:',
                    '  - MY_SETUP_TOKEN',
                    'scripts:',
                    '  setup: |',
                    `    printf '%s' "$MY_SETUP_TOKEN" > "${outputPath}"`
                ].join('\n')
            });

            await bindSecret({
                name: 'MY_SETUP_TOKEN',
                repoRoot: repo,
                binding: { source: 'local', value: secretValue },
                baseDir: secretBaseDir
            });

            const wt = addRawWorktree(repo, 'secret-inject-ok');
            const okResult = await initializeWorktreeSetup({
                primaryRoot: repo,
                worktreePath: wt.path,
                worktreeName: 'secret-inject-ok',
                branch: wt.branch,
                secretBaseDir
            });

            expect(okResult.setupOutcome).toBe('succeeded');
            expect(readFileSync(outputPath, 'utf8')).toBe(secretValue);
            expect(existsSync(join(repo, '.env'))).toBe(false);
            expect(existsSync(join(wt.path, '.env'))).toBe(false);

            // When setup script prints an injected secret and fails, error output is redacted.
            const failRepo = makeRepo({
                dugongYaml: [
                    'setupAgentStartupPolicy: wait-for-setup',
                    'scripts:',
                    '  setup: |',
                    '    echo "failed with $MY_SETUP_TOKEN" >&2',
                    '    exit 2'
                ].join('\n')
            });
            const failWt = addRawWorktree(failRepo, 'secret-redact-fail');
            const failResult = await initializeWorktreeSetup({
                primaryRoot: failRepo,
                worktreePath: failWt.path,
                worktreeName: 'secret-redact-fail',
                branch: failWt.branch,
                extraEnv: { MY_SETUP_TOKEN: secretValue }
            });

            expect(failResult.setupOutcome).toBe('failed');
            expect(failResult.setupError).toContain('[REDACTED]');
            expect(failResult.setupError).not.toContain(secretValue);
            expect(existsSync(join(failWt.path, '.env'))).toBe(false);
        });
    });
});
