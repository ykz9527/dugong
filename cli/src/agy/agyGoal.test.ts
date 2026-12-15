import { describe, expect, it } from 'vitest';
import {
    agyGoalUpdatedEvent,
    findAgyGoalMarker,
    findAgyGoalMarkerInSteps,
    parseAgyGoalCommand,
    settleAgyGoalTurn,
    startAgyGoal,
    withAgyGoalStatus
} from './agyGoal';

describe('parseAgyGoalCommand', () => {
    it('reads set, show, and clear, and ignores the task context after the command', () => {
        expect(parseAgyGoalCommand('/goal make the tests pass\n\n<task-context>\ntask\n</task-context>'))
            .toEqual({ kind: 'set', objective: 'make the tests pass' });
        expect(parseAgyGoalCommand('  /goal  ')).toEqual({ kind: 'show' });
        expect(parseAgyGoalCommand('/goal status')).toEqual({ kind: 'show' });
        expect(parseAgyGoalCommand('/goal Cancel')).toEqual({ kind: 'clear' });
        expect(parseAgyGoalCommand('/goals')).toBeNull();
        expect(parseAgyGoalCommand('set a /goal')).toBeNull();
    });
});

describe('findAgyGoalMarker', () => {
    it('takes the last marker in the text', () => {
        expect(findAgyGoalMarker('done.\n\n<!-- GOAL_COMPLETE -->')).toBe('complete');
        expect(findAgyGoalMarker('<!-- GOAL_COMPLETE --> then <!--GOAL_CANCELLED-->')).toBe('cancelled');
        expect(findAgyGoalMarker('GOAL_COMPLETE without the comment')).toBeNull();
    });

    it('reads only the model\'s responses in a wakeup\'s transcript steps', () => {
        expect(findAgyGoalMarkerInSteps([
            { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'Once complete, include <!-- GOAL_COMPLETE -->' },
            { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Still working.' }
        ])).toBeNull();
        expect(findAgyGoalMarkerInSteps([
            { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done.\n\n<!-- GOAL_COMPLETE -->' }
        ])).toBe('complete');
    });
});

describe('settleAgyGoalTurn', () => {
    it('pauses a goal whose turn ended without a marker, and counts only active time', () => {
        const goal = startAgyGoal('ship it', 1_000);
        const paused = settleAgyGoalTurn(goal, null, 11_000)!;
        expect(paused).toMatchObject({ status: 'paused', timeUsedMs: 10_000, activeSince: null });

        const resumed = withAgyGoalStatus(paused, 'active', 100_000);
        const complete = settleAgyGoalTurn(resumed, 'complete', 105_000)!;
        expect(complete).toMatchObject({ status: 'complete', timeUsedMs: 15_000 });
        expect(agyGoalUpdatedEvent(complete, 'conv', 200_000).goal).toMatchObject({
            threadId: 'conv',
            objective: 'ship it',
            status: 'complete',
            timeUsedSeconds: 15
        });

        expect(settleAgyGoalTurn(resumed, 'cancelled', 105_000)).toBeNull();
    });
});
