import type { SessionProgressPhase, SessionProgressReport } from '@hapi/protocol/schemas';

/** Output counts are reported at most this often. */
const OUTPUT_REPORT_INTERVAL_MS = 1000;
/** A phase change goes out quickly, but a burst of tiny blocks still coalesces. */
const PHASE_REPORT_INTERVAL_MS = 250;

/**
 * Tracks what the agent is producing inside a running turn and reports it to
 * the hub, throttled. Agents emit whole messages only when a block is done
 * (a long reply or a large file write can take tens of seconds), so this is
 * what tells the viewer the agent is still working in between.
 *
 * Turn boundaries come from the session's thinking state; launchers only
 * feed phases and output sizes from the agent's own stream.
 */
export class SessionProgressReporter {
    private active = false;
    private phase: SessionProgressPhase = 'waiting';
    private toolName: string | null = null;
    private phaseStartedAt = 0;
    private outputChars = 0;
    private lastOutputAt: number | null = null;
    private lastSentAt = 0;
    private timer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly send: (report: SessionProgressReport) => void,
        private readonly now: () => number = Date.now
    ) {}

    beginTurn(): void {
        this.cancelTimer();
        this.active = true;
        this.phase = 'waiting';
        this.toolName = null;
        this.phaseStartedAt = this.now();
        this.outputChars = 0;
        this.lastOutputAt = null;
    }

    endTurn(): void {
        this.active = false;
        this.cancelTimer();
    }

    setPhase(phase: SessionProgressPhase, toolName: string | null = null): void {
        if (!this.active) {
            return;
        }
        const nextToolName = phase === 'tool' || phase === 'running' ? toolName : null;
        if (phase === this.phase && nextToolName === this.toolName) {
            return;
        }
        this.phase = phase;
        this.toolName = nextToolName;
        this.phaseStartedAt = this.now();
        this.schedule(PHASE_REPORT_INTERVAL_MS);
    }

    addOutput(chars: number): void {
        if (!this.active || !(chars > 0)) {
            return;
        }
        this.outputChars += chars;
        this.lastOutputAt = this.now();
        this.schedule(OUTPUT_REPORT_INTERVAL_MS);
    }

    private schedule(minGapMs: number): void {
        if (this.timer) {
            // The pending send reads the state when it fires.
            return;
        }
        const wait = Math.max(0, this.lastSentAt + minGapMs - this.now());
        if (wait === 0) {
            this.flush();
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.flush();
        }, wait);
    }

    private flush(): void {
        if (!this.active) {
            return;
        }
        const now = this.now();
        this.lastSentAt = now;
        this.send({
            phase: this.phase,
            toolName: this.toolName,
            outputChars: this.outputChars,
            phaseElapsedMs: Math.max(0, now - this.phaseStartedAt),
            sinceOutputMs: this.lastOutputAt === null ? null : Math.max(0, now - this.lastOutputAt)
        });
    }

    private cancelTimer(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
}
