import { describe, expect, it } from 'vitest'
import type { TaskSummary } from '@hapi/protocol'
import { buildProjectOverview, formatShortProjectPath } from './projectOverview'

function makeTask(overrides: Partial<TaskSummary>): TaskSummary {
    return {
        id: 't-1',
        namespace: 'default',
        title: 'Task',
        column: 'running',
        machineId: 'm1',
        workdir: '/home/fdse/ytest/pitwall',
        isolation: 'simple',
        worktreeName: null,
        baseRef: null,
        branch: null,
        worktreePath: null,
        spawn: { flavor: 'agy' },
        currentSessionId: 's-1',
        lastRunId: null,
        lastRunStatus: 'running',
        lastError: null,
        pullRequest: null,
        archivedAt: null,
        createdAt: 100,
        updatedAt: 100,
        seq: 1,
        ...overrides,
    }
}

describe('buildProjectOverview', () => {
    it('groups tasks by normalized workdir, counts stages, and skips archived tasks', () => {
        const groups = buildProjectOverview(
            [
                makeTask({ id: 't1', workdir: '/home/fdse/ytest/pitwall/', column: 'running', updatedAt: 200 }),
                makeTask({ id: 't2', workdir: '/home/fdse/ytest/pitwall', column: 'blocked', updatedAt: 150 }),
                makeTask({ id: 't3', workdir: '/home/fdse/ytest/pitwall', column: 'done', updatedAt: 300 }),
                makeTask({ id: 't4', workdir: '/home/fdse/ytest/pitwall', column: 'running', archivedAt: 400 }),
                makeTask({ id: 't5', workdir: '/home/fdse/yk', column: 'backlog', lastRunStatus: null, updatedAt: 500 }),
            ],
            () => 0
        )

        expect(groups).toHaveLength(2)
        expect(groups[0].name).toBe('pitwall')
        expect(groups[0].shortPath).toBe('~/ytest/pitwall')
        expect(groups[0].counts).toEqual({
            needsYou: 1,
            inReview: 0,
            working: 1,
            mergeable: 0,
            parked: 0,
        })
        expect(groups[0].doneCount).toBe(1)
        expect(groups[0].activeTasks.map((i) => i.task.id)).toEqual(['t2', 't1'])

        expect(groups[1].name).toBe('yk')
        expect(groups[1].counts.parked).toBe(1)
    })

    it('disambiguates projects sharing the same folder basename', () => {
        const groups = buildProjectOverview(
            [
                makeTask({ id: 'a', workdir: '/srv/team-a/app', updatedAt: 200 }),
                makeTask({ id: 'b', workdir: '/srv/team-b/app', updatedAt: 100 }),
            ],
            () => 0
        )

        expect(groups.map((g) => g.name)).toEqual(['team-a/app', 'team-b/app'])
    })

    it('formats home and deep paths compactly', () => {
        expect(formatShortProjectPath('/home/fdse/yk')).toBe('~/yk')
        expect(formatShortProjectPath('/Users/alice/dev/repo')).toBe('~/dev/repo')
        expect(formatShortProjectPath('/srv/a/b/c/d')).toBe('…/b/c/d')
    })
})
