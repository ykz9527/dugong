import { describe, test, expect } from 'bun:test'
import { applyTeamStateDelta, extractTeamStateFromMessageContent } from './teams'
import type { TeamState, TeamTask } from '@hapi/protocol/types'

const baseTeamState: TeamState = {
    teamName: 'test-team',
    members: [{ name: 'lead', status: 'active' }],
    tasks: [],
    messages: [],
    updatedAt: 1000
}

function getTasks(result: TeamState | null | undefined): TeamTask[] {
    expect(result).toBeTruthy()
    return result!.tasks ?? []
}

describe('applyTeamStateDelta - orphan TaskUpdate', () => {
    test('should skip inserting task without title (orphan TaskUpdate)', () => {
        const result = applyTeamStateDelta(baseTeamState, {
            tasks: [{ id: 'task-1', status: 'in_progress' } as any],
            updatedAt: 2000
        })

        expect(getTasks(result)).toEqual([])
    })

    test('should insert task when title is present (normal TaskCreate)', () => {
        const result = applyTeamStateDelta(baseTeamState, {
            tasks: [{ id: 'task-1', title: 'Do something', status: 'pending' }],
            updatedAt: 2000
        })

        const tasks = getTasks(result)
        expect(tasks).toHaveLength(1)
        expect(tasks[0]).toMatchObject({ title: 'Do something' })
    })

    test('should update existing task even without title (normal TaskUpdate)', () => {
        const stateWithTask: TeamState = {
            ...baseTeamState,
            tasks: [{ id: 'task-1', title: 'Do something', status: 'pending' }]
        }

        const result = applyTeamStateDelta(stateWithTask, {
            tasks: [{ id: 'task-1', status: 'completed' } as any],
            updatedAt: 2000
        })

        const tasks = getTasks(result)
        expect(tasks).toHaveLength(1)
        expect(tasks[0]).toMatchObject({ title: 'Do something', status: 'completed' })
    })

    test('should handle mixed: existing task update + orphan new task', () => {
        const stateWithTask: TeamState = {
            ...baseTeamState,
            tasks: [{ id: 'task-1', title: 'Existing task', status: 'pending' }]
        }

        const result = applyTeamStateDelta(stateWithTask, {
            tasks: [
                { id: 'task-1', status: 'in_progress' } as any,
                { id: 'task-2', status: 'completed' } as any,
            ],
            updatedAt: 2000
        })

        const tasks = getTasks(result)
        expect(tasks).toHaveLength(1)
        expect(tasks[0]).toMatchObject({ id: 'task-1', status: 'in_progress' })
    })
})

describe('agy swarm workers in the team panel', () => {
    const toolCall = (name: string, input: Record<string, unknown>) => ({
        role: 'agent',
        content: { type: 'codex', data: { type: 'tool-call', name, callId: name, input } }
    })

    function apply(state: TeamState | null, name: string, input: Record<string, unknown>): TeamState | null {
        const delta = extractTeamStateFromMessageContent(toolCall(name, input))
        return delta ? applyTeamStateDelta(state, delta) : state
    }

    test('counts a worker as a member and marks it shut down when closed', () => {
        let state = apply(null, 'TeamCreate', { team_name: 'Write files' })
        state = apply(state, 'Task', { team_name: 'Write files', name: 'alpha', description: 'Swarm worker: @alpha' })
        expect(state?.members).toEqual([{ name: 'alpha', agentType: undefined, status: 'active' }])
        expect(state?.tasks).toMatchObject([{ id: 'agent:alpha', status: 'in_progress' }])

        state = apply(state, 'close_agent', { target: 'alpha', team_name: 'Write files' })
        expect(state?.members).toMatchObject([{ name: 'alpha', status: 'shutdown' }])
        expect(state?.tasks).toMatchObject([{ id: 'agent:alpha', status: 'completed' }])
    })

    test('leaves team state alone for a close_agent without a team (codex)', () => {
        expect(extractTeamStateFromMessageContent(toolCall('close_agent', { target: 'agent-1' }))).toBeNull()
    })
})
