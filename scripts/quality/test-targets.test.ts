import { afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
    collectGitChangedFiles,
    findDirectTestTargets,
    parseTestTargetsArgs
} from './test-targets'

const tempDirs: string[] = []

function makeTempRepo(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'dugong-test-targets-'))
    tempDirs.push(dir)
    return dir
}

function writeFiles(root: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, rel)
        mkdirSync(path.dirname(abs), { recursive: true })
        writeFileSync(abs, content, 'utf8')
    }
}

function runGit(cwd: string, args: string[]): void {
    execFileSync('git', ['-C', cwd, ...args], {
        stdio: 'ignore',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com'
        }
    })
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir) rmSync(dir, { recursive: true, force: true })
    }
})

describe('test-targets', () => {
    it('parses file args, --base, and --json and rejects conflicting combinations', () => {
        expect(parseTestTargetsArgs(['cli/src/a.ts', '--json'])).toEqual({
            files: ['cli/src/a.ts'],
            base: undefined,
            json: true,
            help: false
        })
        expect(parseTestTargetsArgs(['--base', 'origin/main'])).toEqual({
            files: [],
            base: 'origin/main',
            json: false,
            help: false
        })
        expect(parseTestTargetsArgs(['--base=HEAD~1', '--json'])).toEqual({
            files: [],
            base: 'HEAD~1',
            json: true,
            help: false
        })
        expect(() => parseTestTargetsArgs(['cli/src/a.ts', '--base=main'])).toThrow(/not both/)
        expect(() => parseTestTargetsArgs(['--base'])).toThrow(/Missing value/)
    })

    it('resolves relative imports, package @/* aliases, @hapi/protocol subpaths, and barrel symbols', () => {
        const root = makeTempRepo()
        writeFiles(root, {
            'shared/package.json': JSON.stringify({
                name: '@hapi/protocol',
                exports: {
                    '.': './src/index.ts',
                    './modes': './src/modes.ts',
                    './voice-personality': './src/voicePersonality.ts'
                }
            }),
            'shared/src/index.ts': [
                "export * from './modes'",
                "export * from './voicePersonality'",
                "export * from './other'"
            ].join('\n'),
            'shared/src/modes.ts': 'export const MODES = ["a"] as const\n',
            'shared/src/voicePersonality.ts': 'export function formatVoice() { return "ok" }\n',
            'shared/src/other.ts': 'export const OTHER = 1\n',
            'cli/src/runner/worktree.ts': 'export function createWorktree() {}\n',
            'cli/src/runner/worktree.test.ts': "import { createWorktree } from './worktree'\n",
            'cli/src/commands/start.test.ts': "import { createWorktree } from '@/runner/worktree'\n",
            'web/src/lib/ime.ts': 'export function isImeComposing() { return false }\n',
            'web/src/components/Composer.test.tsx': "import { isImeComposing } from '@/lib/ime'\n",
            'hub/src/modes.test.ts': "import { MODES } from '@hapi/protocol/modes'\n",
            'hub/src/barrelMatch.test.ts': "import { MODES } from '@hapi/protocol'\n",
            'hub/src/barrelOther.test.ts': "import { OTHER } from '@hapi/protocol'\n",
            'hub/src/voice.test.ts': "import { formatVoice } from '@hapi/protocol/voice-personality'\n",
            'hub/src/unrelated.test.ts': "import { something } from './localOnly'\n"
        })

        expect(findDirectTestTargets(root, ['cli/src/runner/worktree.ts'])).toEqual([
            'cli/src/commands/start.test.ts',
            'cli/src/runner/worktree.test.ts'
        ])

        expect(findDirectTestTargets(root, ['web/src/lib/ime.ts'])).toEqual([
            'web/src/components/Composer.test.tsx'
        ])

        // Subpath + barrel symbol match, without pulling in barrelOther.test.ts
        expect(findDirectTestTargets(root, ['shared/src/modes.ts'])).toEqual([
            'hub/src/barrelMatch.test.ts',
            'hub/src/modes.test.ts'
        ])

        // Custom export alias `./voice-personality` -> `./src/voicePersonality.ts`
        expect(findDirectTestTargets(root, ['shared/src/voicePersonality.ts'])).toEqual([
            'hub/src/voice.test.ts'
        ])

        // Direct test file passes through even with no importers
        expect(findDirectTestTargets(root, ['hub/src/unrelated.test.ts'])).toEqual([
            'hub/src/unrelated.test.ts'
        ])
    })

    it('does not swallow preceding export declarations into subsequent import statements', () => {
        const root = makeTempRepo()
        writeFiles(root, {
            'shared/package.json': JSON.stringify({
                name: '@hapi/protocol',
                exports: { '.': './src/index.ts' }
            }),
            'shared/src/index.ts': "export * from './a'\nexport * from './b'\n",
            'shared/src/a.ts': 'export const ALPHA = 1\n',
            'shared/src/b.ts': 'export const BETA = 2\n',
            'hub/src/sample.test.ts': [
                'export const helper = 42',
                "import { BETA } from '@hapi/protocol'",
                'console.log(helper, BETA)'
            ].join('\n')
        })

        // Importing BETA after an export statement must only match b.ts, not a.ts.
        expect(findDirectTestTargets(root, ['shared/src/a.ts'])).toEqual([])
        expect(findDirectTestTargets(root, ['shared/src/b.ts'])).toEqual(['hub/src/sample.test.ts'])
    })

    it('detects git-changed files against --base ref including untracked tests', () => {
        const root = makeTempRepo()
        writeFiles(root, {
            'cli/src/util.ts': 'export const value = 1\n',
            'cli/src/util.test.ts': "import { value } from './util'\nconsole.log(value)\n"
        })
        runGit(root, ['init', '-b', 'main'])
        runGit(root, ['add', '.'])
        runGit(root, ['commit', '-m', 'init'])
        runGit(root, ['checkout', '-b', 'feat'])

        writeFiles(root, {
            'cli/src/util.ts': 'export const value = 2\n',
            'cli/src/newOnly.test.ts': "import { value } from './util'\nconsole.log(value)\n"
        })

        const changed = collectGitChangedFiles(root, 'main')
        expect(changed).toEqual(['cli/src/newOnly.test.ts', 'cli/src/util.ts'])
        expect(findDirectTestTargets(root, changed)).toEqual([
            'cli/src/newOnly.test.ts',
            'cli/src/util.test.ts'
        ])
    })
})
