import { stripTaskContext } from '@/claude/assistantRole';
import type { AgyTranscriptStep } from './agyReactiveWakeup';

/**
 * agy runs `/goal` itself: its Stop hook keeps the one `session/prompt` going
 * until the model writes GOAL_COMPLETE (or GOAL_CANCELLED when asked to stop).
 * ACP reports nothing else about the goal, so HAPI follows these markers and
 * the turn's end to show the goal's state.
 */
export type AgyGoalCommand =
    | { kind: 'show' }
    | { kind: 'clear' }
    | { kind: 'set'; objective: string };

export type AgyGoalMarker = 'complete' | 'cancelled';

export type AgyGoalStatus = 'active' | 'paused' | 'complete';

export type AgyGoal = {
    objective: string;
    status: AgyGoalStatus;
    createdAt: number;
    updatedAt: number;
    /** Time spent active, not counting the time since `activeSince`. */
    timeUsedMs: number;
    activeSince: number | null;
};

/** The prompt that makes agy drop a goal: it answers with GOAL_CANCELLED. */
export const AGY_GOAL_CANCEL_PROMPT = 'Cancel the active goal now. Do not do any more work on it.';

export const AGY_GOAL_PAUSED_NOTICE = 'Goal paused. Your next message resumes it; send /goal clear to cancel it.';

export function parseAgyGoalCommand(text: string): AgyGoalCommand | null {
    const match = /^\s*\/goal(?:\s+([\s\S]*))?$/i.exec(stripTaskContext(text));
    if (!match) return null;
    const rest = (match[1] ?? '').trim();
    if (!rest || /^(status|show)$/i.test(rest)) return { kind: 'show' };
    if (/^(clear|cancel|stop)$/i.test(rest)) return { kind: 'clear' };
    return { kind: 'set', objective: rest };
}

/** The last goal marker in a settled text segment. */
export function findAgyGoalMarker(text: string): AgyGoalMarker | null {
    let marker: AgyGoalMarker | null = null;
    for (const match of text.matchAll(/<!--\s*GOAL_(COMPLETE|CANCELLED)\s*-->/g)) {
        marker = match[1] === 'COMPLETE' ? 'complete' : 'cancelled';
    }
    return marker;
}

/** The last goal marker in the model's responses of transcript steps (a wakeup agy ran on its own). */
export function findAgyGoalMarkerInSteps(steps: readonly AgyTranscriptStep[]): AgyGoalMarker | null {
    let marker: AgyGoalMarker | null = null;
    for (const step of steps) {
        if (step.source !== 'MODEL' || step.type !== 'PLANNER_RESPONSE' || !step.content) continue;
        marker = findAgyGoalMarker(step.content) ?? marker;
    }
    return marker;
}

export function startAgyGoal(objective: string, now: number): AgyGoal {
    return { objective, status: 'active', createdAt: now, updatedAt: now, timeUsedMs: 0, activeSince: now };
}

export function withAgyGoalStatus(goal: AgyGoal, status: AgyGoalStatus, now: number): AgyGoal {
    if (goal.status === status) return goal;
    const timeUsedMs = goal.activeSince !== null ? goal.timeUsedMs + Math.max(0, now - goal.activeSince) : goal.timeUsedMs;
    return {
        ...goal,
        status,
        updatedAt: now,
        timeUsedMs,
        activeSince: status === 'active' ? now : null
    };
}

/**
 * A goal turn ends one of three ways: agy wrote GOAL_CANCELLED (null: the goal
 * is gone), GOAL_COMPLETE, or neither — stopped, failed, or cut short. agy
 * keeps the goal in that last case and resumes it on the next message.
 */
export function settleAgyGoalTurn(goal: AgyGoal, marker: AgyGoalMarker | null, now: number): AgyGoal | null {
    if (marker === 'cancelled') return null;
    if (marker === 'complete') return withAgyGoalStatus(goal, 'complete', now);
    return goal.status === 'active' ? withAgyGoalStatus(goal, 'paused', now) : goal;
}

/** Codex's `thread_goal_updated` shape, which the web's status panel reads. */
export function agyGoalUpdatedEvent(goal: AgyGoal, threadId: string, now: number) {
    const timeUsedMs = goal.activeSince !== null ? goal.timeUsedMs + Math.max(0, now - goal.activeSince) : goal.timeUsedMs;
    return {
        type: 'thread_goal_updated',
        threadId,
        goal: {
            threadId,
            objective: goal.objective,
            status: goal.status,
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: Math.round(timeUsedMs / 1000),
            createdAt: Math.floor(goal.createdAt / 1000),
            updatedAt: Math.floor(goal.updatedAt / 1000)
        }
    };
}

export function agyGoalClearedEvent(threadId: string) {
    return { type: 'thread_goal_cleared', threadId };
}

export function describeAgyGoal(goal: AgyGoal | null): string {
    if (!goal) return 'No goal set. Usage: /goal <objective>, /goal clear';
    return `Goal (${goal.status}): ${goal.objective}`;
}
