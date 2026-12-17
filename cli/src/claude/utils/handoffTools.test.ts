import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHandoffPayload, loadVerifyEvidenceDir } from './handoffTools'

const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex'
)

const tempDirs: string[] = []
function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dugong-cli-handoff-'))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) rmSync(dir, { recursive: true, force: true })
    }
})

describe('handoffTools', () => {
    it('loads screenshots and assertion summary from dugong-verify evidence.json and ignores escaping paths', async () => {
        const outer = makeDir()
        const evidenceDir = join(outer, 'evidence')
        const { mkdirSync } = await import('node:fs')
        mkdirSync(evidenceDir, { recursive: true })
        writeFileSync(join(evidenceDir, 'shot.png'), TINY_PNG)
        writeFileSync(join(outer, 'outside.png'), TINY_PNG)
        writeFileSync(join(evidenceDir, 'evidence.json'), JSON.stringify({
            ok: true,
            screenshots: [
                { name: 'banner', path: 'shot.png', route: '/sessions/1' },
                { name: 'escape', path: '../outside.png', route: '/etc' }
            ],
            assertions: [
                { kind: 'visible', target: 'banner', ok: true },
                { kind: 'text', target: 'v1', ok: true }
            ]
        }))

        const loaded = await loadVerifyEvidenceDir(evidenceDir)
        expect(loaded.screenshots).toHaveLength(1)
        expect(loaded.screenshots[0].label).toBe('banner')
        expect(loaded.screenshots[0].mimeType).toBe('image/png')
        expect(loaded.evidence).toEqual([
            {
                kind: 'test',
                label: 'dugong-verify assertions (2/2)',
                summary: 'All verification assertions passed',
                passed: true
            }
        ])
    })

    it('rejects non-image files passed as screenshots', async () => {
        const dir = makeDir()
        const txt = join(dir, 'secret.txt')
        writeFileSync(txt, 'API_KEY=12345')

        await expect(buildHandoffPayload({
            sessionId: 'sess-1',
            changes: ['x'],
            screenshotPaths: [txt]
        })).rejects.toThrow('Unsupported screenshot format')
    })
})
