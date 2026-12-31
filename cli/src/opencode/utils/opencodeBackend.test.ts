import { createServer } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const constructorCalls: Array<{ command: string; args?: string[]; env?: Record<string, string> }> = [];

vi.mock('@/agent/backends/acp', () => ({
    AcpSdkBackend: vi.fn().mockImplementation(function (
        this: unknown,
        opts: { command: string; args?: string[]; env?: Record<string, string> }
    ) {
        constructorCalls.push(opts);
        return { __opts: opts };
    })
}));

import { allocateFreePort, createOpencodeBackend } from './opencodeBackend';

describe('allocateFreePort', () => {
    it('resolves a bindable loopback port number', async () => {
        const port = await allocateFreePort('127.0.0.1');
        expect(typeof port).toBe('number');
        expect(Number.isInteger(port)).toBe(true);
        expect(port).toBeGreaterThan(0);
        expect(port).toBeLessThan(65536);
    });

    it('releases the port so a later caller can bind the exact returned port', async () => {
        // Each call must close its probe socket before resolving, otherwise a
        // consumer that immediately binds the returned port would hit EADDRINUSE.
        const port = await allocateFreePort('127.0.0.1');
        await new Promise<void>((resolve, reject) => {
            const server = createServer();
            server.once('error', reject);
            server.listen(port, '127.0.0.1', () => {
                server.close((err) => (err ? reject(err) : resolve()));
            });
        });
        expect(port).toBeGreaterThan(0);
    });
});

describe('createOpencodeBackend', () => {
    beforeEach(() => {
        constructorCalls.length = 0;
    });

    it('passes --port and --hostname args when provided', () => {
        createOpencodeBackend({ cwd: '/tmp/x', port: 5555, hostname: '127.0.0.1' });
        expect(constructorCalls[0]?.args).toEqual([
            'acp', '--cwd', '/tmp/x', '--port', '5555', '--hostname', '127.0.0.1'
        ]);
    });

    it('omits --port/--hostname when not provided (backward compatible)', () => {
        createOpencodeBackend({ cwd: '/tmp/x' });
        expect(constructorCalls[0]?.args).toEqual(['acp', '--cwd', '/tmp/x']);
    });
});
