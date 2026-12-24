import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('schema migration v49 to v50', () => {
    it('adds the goal tables to a v49 database and keeps its cards', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v50-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        const seeded = new Store(dbPath)
        const task = seeded.tasks.create({ namespace: 'default', title: 'Card', prompt: 'Do it', workdir: '/w', spawn: {} })
        seeded.close()

        const raw = new Database(dbPath)
        raw.exec('DROP TABLE task_goal_steps; DROP TABLE task_goals; PRAGMA user_version = 49;')
        raw.close()

        const migrated = new Store(dbPath)
        const goal = migrated.taskGoals.create({ namespace: 'default', workspaceUserId: 'u', title: 'Goal', machineId: null, workdir: '/w', spawn: {} })
        expect(migrated.taskGoals.addStep(goal.id, task.id, 'merged')).toBe(true)
        expect(migrated.taskGoals.addStep(goal.id, task.id, 'merged')).toBe(false)
        expect(migrated.taskGoals.get(goal.id)!.steps.map((step) => step.taskId)).toEqual([task.id])
        migrated.tasks.delete(task.id, 'default')
        expect(migrated.taskGoals.get(goal.id)!.steps).toEqual([])
        migrated.close()
    })
})
