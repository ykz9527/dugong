import { describe, expect, it } from 'vitest'
import { selectSmartWorkdir } from './machineSelection'

describe('selectSmartWorkdir', () => {
    it('prefers initialWorkdir, then lastWorkdir, before smart fallbacks', () => {
        expect(selectSmartWorkdir({
            initialWorkdir: '/srv/initial',
            lastWorkdir: '/srv/last',
            userPaths: ['/srv/mine'],
            recentWorkdirs: ['/srv/recent'],
            roots: ['/srv']
        })).toBe('/srv/initial')

        expect(selectSmartWorkdir({
            lastWorkdir: '/srv/last',
            userPaths: ['/srv/mine'],
            recentWorkdirs: ['/srv/recent'],
            roots: ['/srv']
        })).toBe('/srv/last')
    })

    it('picks the only bound user directory first when no initial or last workdir exists', () => {
        expect(selectSmartWorkdir({
            userPaths: ['/srv/only-mine'],
            recentWorkdirs: ['/srv/recent-a', '/srv/recent-b'],
            roots: ['/srv']
        })).toBe('/srv/only-mine')
    })

    it('falls back to the most recent workdir when userPaths is empty or has multiple paths', () => {
        expect(selectSmartWorkdir({
            userPaths: ['/srv/a', '/srv/b'],
            recentWorkdirs: ['/srv/recent-latest', '/srv/recent-older'],
            roots: ['/srv']
        })).toBe('/srv/recent-latest')

        expect(selectSmartWorkdir({
            userPaths: [],
            recentWorkdirs: ['/srv/recent-latest'],
            roots: ['/srv']
        })).toBe('/srv/recent-latest')
    })

    it('falls back to the single machine root when userPaths is not single and recentWorkdirs is empty', () => {
        expect(selectSmartWorkdir({
            userPaths: [],
            recentWorkdirs: [],
            roots: ['/srv']
        })).toBe('/srv')

        expect(selectSmartWorkdir({
            userPaths: ['/srv/a', '/srv/b'],
            recentWorkdirs: [],
            roots: ['/srv']
        })).toBe('/srv')
    })

    it('returns empty string when multiple roots exist and no single user path or recent workdir is available', () => {
        expect(selectSmartWorkdir({
            userPaths: [],
            recentWorkdirs: [],
            roots: ['/srv', '/opt']
        })).toBe('')
    })
})
