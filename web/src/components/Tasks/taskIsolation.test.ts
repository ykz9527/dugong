import { afterEach, describe, expect, it } from 'vitest'
import {
    hasActiveTaskInDirectory,
    readRememberedIsolation,
    recommendTaskIsolation,
    rememberIsolation
} from './taskIsolation'

afterEach(() => {
    localStorage.clear()
})

describe('taskIsolation', () => {
    it('always picks simple for non-git directories even if remembered or code prompt', () => {
        expect(recommendTaskIsolation({
            workdir: '/srv/notes',
            prompt: 'Fix bug and open PR',
            isGitRepo: false,
            remembered: 'worktree',
            hasActiveTaskInDir: true
        })).toEqual({ mode: 'simple', reason: 'notGitRepo' })
    })

    it('honors per-directory remembered preference before heuristics', () => {
        rememberIsolation('/home/kzz/yk/', 'simple')
        expect(readRememberedIsolation('/home/kzz/yk')).toBe('simple')

        expect(recommendTaskIsolation({
            workdir: '/home/kzz/yk',
            prompt: 'Fix timeout bug and open PR',
            isGitRepo: true,
            remembered: readRememberedIsolation('/home/kzz/yk'),
            hasActiveTaskInDir: true
        })).toEqual({ mode: 'simple', reason: 'remembered' })
    })

    it('picks worktree when the same git repo already has an active running or review task', () => {
        const active = hasActiveTaskInDirectory([
            { workdir: '/srv/app/', column: 'running', archivedAt: null },
            { workdir: '/srv/other', column: 'done', archivedAt: null }
        ], '/srv/app')
        expect(active).toBe(true)

        expect(recommendTaskIsolation({
            workdir: '/srv/app',
            prompt: 'Inspect logs',
            isGitRepo: true,
            remembered: null,
            hasActiveTaskInDir: active
        })).toEqual({ mode: 'worktree', reason: 'concurrentActive' })
    })

    it('picks worktree for clear code/PR prompts and simple for paper/experiment prompts', () => {
        expect(recommendTaskIsolation({
            workdir: '/srv/app',
            prompt: '修复登录超时 bug 并提 PR',
            isGitRepo: true,
            remembered: null,
            hasActiveTaskInDir: false
        })).toEqual({ mode: 'worktree', reason: 'codeIntent' })

        expect(recommendTaskIsolation({
            workdir: '/home/kzz/yk',
            prompt: '补跑实验并生成对比图 PNG',
            isGitRepo: true,
            remembered: null,
            hasActiveTaskInDir: false
        })).toEqual({ mode: 'simple', reason: 'defaultDirect' })

        // Mixed prompt mentioning fixing an experiment script stays simple.
        expect(recommendTaskIsolation({
            workdir: '/home/kzz/yk',
            prompt: '修复论文评测脚本并补跑实验',
            isGitRepo: true,
            remembered: null,
            hasActiveTaskInDir: false
        })).toEqual({ mode: 'simple', reason: 'defaultDirect' })
    })
})
