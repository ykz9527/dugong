import { describe, expect, it } from 'vitest'
import { LEGACY_TASK_ERROR_PREFIX, TASK_ERROR_CODES, encodeTaskError } from '@hapi/protocol'
import { formatTaskError } from './taskError'

const t = (key: string) => ({
    'board.error.run.interrupted': '这次运行被打断了',
    'board.error.run.sessionDeleted': '运行会话已被删除',
    'board.error.run.promptUndelivered': 'agent 没收到任务',
    'board.error.run.sessionError': '会话以错误结束',
    'board.error.run.timedOut': '定时运行已超时',
    'board.error.run.oomKilled': '会话因内存超限被系统终止（OOM）',
    'board.error.run.killed': '会话进程被系统强制终止（SIGKILL）'
}[key] ?? key)

describe('formatTaskError', () => {
    it('localises dugong-prefixed and legacy hapi-prefixed hub errors', () => {
        for (const code of TASK_ERROR_CODES) {
            const expected = t(`board.error.${code}`)
            expect(formatTaskError(encodeTaskError(code), t)).toBe(expected)
            expect(formatTaskError(`${LEGACY_TASK_ERROR_PREFIX}${code}`, t)).toBe(expected)
        }
    })

    it('appends the detail a coded error carries for both prefixes', () => {
        expect(formatTaskError(encodeTaskError('run.promptUndelivered', 'socket hung up'), t))
            .toBe('agent 没收到任务（socket hung up）')
        expect(formatTaskError('hapi:run.promptUndelivered|socket hung up', t))
            .toBe('agent 没收到任务（socket hung up）')
    })

    it('passes agent and git output through untouched', () => {
        // Translating this would destroy the string the operator needs to search for.
        expect(formatTaskError('protected branch hook declined', t))
            .toBe('protected branch hook declined')
        expect(formatTaskError('runner offline', t)).toBe('runner offline')
    })

    it('leaves an unknown prefixed code alone rather than showing a raw key', () => {
        expect(formatTaskError('dugong:something.new', t)).toBe('dugong:something.new')
        expect(formatTaskError('hapi:something.new', t)).toBe('hapi:something.new')
    })

    it('returns null for empty or whitespace-only errors', () => {
        expect(formatTaskError(null, t)).toBeNull()
        expect(formatTaskError(undefined, t)).toBeNull()
        expect(formatTaskError('', t)).toBeNull()
        expect(formatTaskError('   ', t)).toBeNull()
    })
})
