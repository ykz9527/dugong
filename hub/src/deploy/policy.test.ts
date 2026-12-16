import { describe, expect, it } from 'bun:test'
import { deployScope, errorSpike, neverAutoHits, scanAddedLines, sizeProblem } from './policy'

describe('deploy policy', () => {
    it('keeps the never-auto paths, its own included, out of automatic deploys', () => {
        expect(neverAutoHits([
            'web/src/components/SessionList.tsx',
            'hub/src/store/sessions.ts',
            'hub/src/deploy/policy.ts',
            'cli/package.json',
            'package.json',
            'bun.lock',
            'shared/src/schemas.ts',
            '.github/workflows/test.yml'
        ]).map((hit) => hit.path)).toEqual([
            'hub/src/store/sessions.ts',
            'hub/src/deploy/policy.ts',
            'cli/package.json',
            'package.json',
            'bun.lock',
            'shared/src/schemas.ts',
            '.github/workflows/test.yml'
        ])
        expect(neverAutoHits(['hub/src/storefront.ts', 'web/src/store/x.ts'])).toEqual([])
    })

    it('picks the widest program a change reaches', () => {
        expect(deployScope(['web/src/a.tsx', 'docs/x.md'])).toBe('web')
        expect(deployScope(['web/src/a.tsx', 'hub/src/sync/b.ts'])).toBe('hub')
        expect(deployScope(['hub/src/sync/b.ts', 'shared/src/messages.ts'])).toBe('cli')
    })

    it('sends large changes to a person', () => {
        expect(sizeProblem('10\t2\tweb/a.tsx\n-\t-\tweb/logo.png')).toBeNull()
        expect(sizeProblem('300\t101\tweb/a.tsx')).toBe('改了 401 行（上限 400）')
        expect(sizeProblem(Array.from({ length: 13 }, (_, i) => `1\t0\tweb/f${i}.ts`).join('\n'))).toBe('改了 13 个文件（上限 12）')
    })

    it('finds secrets and private strings in added lines only', () => {
        const diff = [
            '+++ b/web/src/a.ts',
            '-const old = "ghp_000000000000000000000000000000000000"',
            '+const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"',
            '+const home = "/home/fdse/.ssh/id_ed25519"',
            '+++ b/hub/src/b.ts',
            '+// reported by 李瑞'
        ].join('\n')
        expect(scanAddedLines(diff, ['/home/fdse', '李瑞', 'x'])).toEqual([
            'web/src/a.ts：像是GitHub token',
            'web/src/a.ts：含有「/home/fdse」',
            'hub/src/b.ts：含有「李瑞」'
        ])
    })

    it('calls it an error spike only when clearly worse', () => {
        expect(errorSpike(0, 20)).toBe(false)
        expect(errorSpike(0, 21)).toBe(true)
        expect(errorSpike(10, 30)).toBe(false)
        expect(errorSpike(10, 31)).toBe(true)
    })
})
