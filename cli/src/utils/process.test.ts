import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getProcessStartMarker, isHapiRunnerProcess, isProcessAlive, parseLinuxProcStartMarker } from './process';

describe('isHapiRunnerProcess', () => {
    // After a reboot a stale runner PID can be reused as a thread ID.
    // kill(tid, 0) succeeds, but it is not a runner process.
    it.runIf(process.platform === 'linux')('rejects a thread ID that is not a process', () => {
        const threadId = readdirSync(`/proc/${process.pid}/task`)
            .map(Number)
            .find((tid) => tid !== process.pid);
        if (threadId === undefined) return;

        expect(isProcessAlive(threadId)).toBe(true);
        expect(isHapiRunnerProcess(threadId)).toBe(false);
    });
});

describe('getProcessStartMarker', () => {
    it('parses Linux /proc/<pid>/stat even when comm contains spaces and parentheses', () => {
        // After `)`, fields[0] is state (field 3) and fields[19] is starttime (field 22)
        const fakeStat = '42 (my (weird) proc) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 1250 999';
        // bootTimeSec = 1704067200 -> 2024-01-01 00:00:00 UTC; +12s -> 00:00:12
        expect(parseLinuxProcStartMarker(fakeStat, 1704067200)).toBe('Mon Jan  1 00:00:12 2024');
    });

    it.runIf(process.platform === 'linux')('matches ps -o lstart= output without spawning ps on Linux', () => {
        const marker = getProcessStartMarker(process.pid);
        const psMarker = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], {
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
        }).trim();
        expect(marker).toBe(psMarker);
    });
});
