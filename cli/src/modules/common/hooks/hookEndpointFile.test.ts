import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    cleanupHookEndpointFile,
    readHookEndpointFile,
    resolveHookEndpointFilePath,
    writeFileIfChanged,
    writeHookEndpointFile
} from './hookEndpointFile';

describe('hookEndpointFile', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'dugong-hook-endpoint-'));
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    describe('writeFileIfChanged', () => {
        it('creates parent directories, writes atomically with requested mode, and leaves no temp files', () => {
            const target = join(tempDir, 'nested', 'dir', 'settings.json');

            const wrote = writeFileIfChanged(target, '{"ok":true}\n', { mode: 0o600 });

            expect(wrote).toBe(true);
            expect(readFileSync(target, 'utf8')).toBe('{"ok":true}\n');
            expect(readdirSync(join(tempDir, 'nested', 'dir'))).toEqual(['settings.json']);
            if (process.platform !== 'win32') {
                expect(statSync(target).mode & 0o777).toBe(0o600);
            }
        });

        it('skips rewriting and preserves mtime and inode when content is byte-identical', () => {
            const target = join(tempDir, 'idempotent.json');
            expect(writeFileIfChanged(target, '{"same":1}')).toBe(true);

            const past = new Date(Date.now() - 60_000);
            utimesSync(target, past, past);
            const before = statSync(target);

            expect(writeFileIfChanged(target, '{"same":1}')).toBe(false);
            expect(writeFileIfChanged(target, Buffer.from('{"same":1}', 'utf8'))).toBe(false);

            const after = statSync(target);
            expect(after.mtimeMs).toBe(before.mtimeMs);
            expect(after.ino).toBe(before.ino);
        });

        it('rewrites atomically when content changes', () => {
            const target = join(tempDir, 'mutable.json');
            expect(writeFileIfChanged(target, '{"v":1}')).toBe(true);
            expect(writeFileIfChanged(target, '{"v":2}')).toBe(true);
            expect(readFileSync(target, 'utf8')).toBe('{"v":2}');
            expect(readdirSync(tempDir)).toEqual(['mutable.json']);
        });
    });

    describe('writeHookEndpointFile & readHookEndpointFile', () => {
        it('atomically writes POSIX KEY=VALUE format with 0o600 permissions and round-trips', () => {
            const endpointPath = join(tempDir, 'hooks', 'endpoint.env');

            const wrote = writeHookEndpointFile(endpointPath, { port: 4312, token: 'tok-abc=123' });

            expect(wrote).toBe(true);
            expect(readFileSync(endpointPath, 'utf8')).toBe(
                'DUGONG_HOOK_PORT=4312\nDUGONG_HOOK_TOKEN=tok-abc=123\n'
            );
            if (process.platform !== 'win32') {
                expect(statSync(endpointPath).mode & 0o777).toBe(0o600);
            }
            expect(readHookEndpointFile(endpointPath)).toEqual({ port: 4312, token: 'tok-abc=123' });
        });

        it('preserves mtime when written again with identical port and token', () => {
            const endpointPath = join(tempDir, 'endpoint.env');
            expect(writeHookEndpointFile(endpointPath, { port: 5100, token: 'stable-token' })).toBe(true);

            const past = new Date(Date.now() - 120_000);
            utimesSync(endpointPath, past, past);
            const before = statSync(endpointPath);

            expect(writeHookEndpointFile(endpointPath, { port: 5100, token: 'stable-token' })).toBe(false);

            const after = statSync(endpointPath);
            expect(after.mtimeMs).toBe(before.mtimeMs);
            expect(after.ino).toBe(before.ino);
        });

        it('updates endpoint atomically when port or token changes', () => {
            const endpointPath = join(tempDir, 'endpoint.env');
            expect(writeHookEndpointFile(endpointPath, { port: 5100, token: 'tok-1' })).toBe(true);
            expect(writeHookEndpointFile(endpointPath, { port: 5200, token: 'tok-2' })).toBe(true);

            expect(readHookEndpointFile(endpointPath)).toEqual({ port: 5200, token: 'tok-2' });
            expect(readdirSync(tempDir)).toEqual(['endpoint.env']);
        });

        it('rejects invalid ports and tokens on write', () => {
            const endpointPath = join(tempDir, 'invalid.env');

            for (const badPort of [0, -1, 65536, 1234.5, Number.NaN, Number.POSITIVE_INFINITY]) {
                expect(() => writeHookEndpointFile(endpointPath, { port: badPort, token: 'ok' })).toThrow();
            }

            for (const badToken of ['', '   ', 'line1\nline2', 'line1\rline2', 'nul\0byte']) {
                expect(() => writeHookEndpointFile(endpointPath, { port: 4312, token: badToken })).toThrow();
            }

            expect(existsSync(endpointPath)).toBe(false);
        });

        it('parses POSIX comments, blank lines, export prefix, and CRLF', () => {
            const endpointPath = join(tempDir, 'posix.env');
            writeFileSync(
                endpointPath,
                '# dugong hook endpoint\r\n\r\nexport DUGONG_HOOK_PORT=6123\r\nexport DUGONG_HOOK_TOKEN=abc=def\r\n',
                'utf8'
            );

            expect(readHookEndpointFile(endpointPath)).toEqual({ port: 6123, token: 'abc=def' });
        });

        it('safely returns null without throwing on missing, directory, malformed, or invalid files', () => {
            expect(readHookEndpointFile(join(tempDir, 'missing.env'))).toBeNull();
            expect(readHookEndpointFile('')).toBeNull();

            const dirPath = join(tempDir, 'dir-as-file');
            mkdirSync(dirPath);
            expect(readHookEndpointFile(dirPath)).toBeNull();

            const corruptCases = [
                '',
                'not a key value line\n',
                'DUGONG_HOOK_PORT=4312\n',
                'DUGONG_HOOK_TOKEN=only-token\n',
                'DUGONG_HOOK_PORT=0\nDUGONG_HOOK_TOKEN=tok\n',
                'DUGONG_HOOK_PORT=70000\nDUGONG_HOOK_TOKEN=tok\n',
                'DUGONG_HOOK_PORT=abc\nDUGONG_HOOK_TOKEN=tok\n',
                'DUGONG_HOOK_PORT=12.5\nDUGONG_HOOK_TOKEN=tok\n',
                'DUGONG_HOOK_PORT=0x50\nDUGONG_HOOK_TOKEN=tok\n',
                'DUGONG_HOOK_PORT=4312\nDUGONG_HOOK_TOKEN=\n',
                'DUGONG_HOOK_PORT=4312\nDUGONG_HOOK_TOKEN=   \n',
                'DUGONG_HOOK_PORT=4312\nDUGONG_HOOK_TOKEN=tok\0bad\n'
            ];

            for (const [index, payload] of corruptCases.entries()) {
                const badPath = join(tempDir, `bad-${index}.env`);
                writeFileSync(badPath, payload, 'utf8');
                expect(readHookEndpointFile(badPath)).toBeNull();
            }
        });
    });

    describe('cleanupHookEndpointFile', () => {
        it('removes an existing endpoint file and swallows ENOENT for missing files', () => {
            const endpointPath = join(tempDir, 'cleanup.env');
            writeHookEndpointFile(endpointPath, { port: 4312, token: 'tok' });
            expect(existsSync(endpointPath)).toBe(true);

            cleanupHookEndpointFile(endpointPath);
            expect(existsSync(endpointPath)).toBe(false);

            expect(() => cleanupHookEndpointFile(endpointPath)).not.toThrow();
            expect(() => cleanupHookEndpointFile(join(tempDir, 'never-existed.env'))).not.toThrow();
        });

        it('only deletes when expected endpoint still owns the file', () => {
            const endpointPath = join(tempDir, 'shared.env');
            writeHookEndpointFile(endpointPath, { port: 4312, token: 'old-tok' });
            writeHookEndpointFile(endpointPath, { port: 4399, token: 'new-tok' });

            cleanupHookEndpointFile(endpointPath, { port: 4312, token: 'old-tok' });
            expect(readHookEndpointFile(endpointPath)).toEqual({ port: 4399, token: 'new-tok' });

            cleanupHookEndpointFile(endpointPath, { port: 4399, token: 'new-tok' });
            expect(existsSync(endpointPath)).toBe(false);
        });
    });

    describe('resolveHookEndpointFilePath', () => {
        it('binds a stable per-session path across restarts while isolating concurrent sessions and flavors', () => {
            const sessionA1 = resolveHookEndpointFilePath('claude', 'sess-alpha', tempDir);
            const sessionA2 = resolveHookEndpointFilePath('claude', 'sess-alpha', tempDir);
            const sessionB = resolveHookEndpointFilePath('claude', 'sess-beta', tempDir);
            const codexA = resolveHookEndpointFilePath('codex', 'sess-alpha', tempDir);

            expect(sessionA1).toBe(sessionA2);
            expect(sessionA1).not.toBe(sessionB);
            expect(sessionA1).not.toBe(codexA);
        });

        it('sanitizes unsafe scope segments without path traversal or collisions', () => {
            const pathA = resolveHookEndpointFilePath('claude', '../escape/one', tempDir);
            const pathB = resolveHookEndpointFilePath('claude', '../escape/two', tempDir);

            expect(pathA.startsWith(tempDir)).toBe(true);
            expect(pathB.startsWith(tempDir)).toBe(true);
            expect(pathA).not.toBe(pathB);
            expect(pathA).not.toContain('..');
        });
    });
});
