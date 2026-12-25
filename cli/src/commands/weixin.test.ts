import { describe, expect, it } from 'vitest'
import { parseWeixinArgs, resolveWorkspaceUserSelection } from './weixin'

describe('dugong weixin CLI args and user selection', () => {
    it('parses subcommands and flags cleanly', () => {
        expect(parseWeixinArgs([])).toEqual({ subcommand: 'help', force: false })
        expect(parseWeixinArgs(['login', '--user', 'Alice', '--force'])).toEqual({
            subcommand: 'login',
            user: 'Alice',
            force: true
        })
        expect(parseWeixinArgs(['install', '--user=u-1'])).toEqual({
            subcommand: 'login',
            user: 'u-1',
            force: false
        })
        expect(parseWeixinArgs(['status'])).toEqual({ subcommand: 'status', user: undefined, force: false })
        expect(parseWeixinArgs(['test', '-u', 'Bob'])).toEqual({ subcommand: 'test', user: 'Bob', force: false })
        expect(parseWeixinArgs(['unbind'])).toEqual({ subcommand: 'logout', user: undefined, force: false })
        expect(() => parseWeixinArgs(['unknown'])).toThrow()
    })

    it('resolves workspace user unambiguously', () => {
        const users = [
            { id: 'u1', name: 'Alice', paths: ['/a'], weixinStatus: null },
            { id: 'u2', name: 'Bob', paths: ['/b'], weixinStatus: 'active' }
        ]
        expect(resolveWorkspaceUserSelection([users[0]!])).toEqual(users[0])
        expect(resolveWorkspaceUserSelection(users)).toBe('need_prompt')
        expect(resolveWorkspaceUserSelection(users, 'bob')).toEqual(users[1])
        expect(resolveWorkspaceUserSelection(users, 'u1')).toEqual(users[0])
        expect(() => resolveWorkspaceUserSelection(users, 'nobody')).toThrow()
        expect(() => resolveWorkspaceUserSelection([])).toThrow()
    })
})
