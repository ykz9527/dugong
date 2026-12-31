import { describe, expect, it } from 'bun:test'
import {
    TYPECHECK_PROJECTS,
    formatTypecheckReport,
    parseTypecheckArgs,
    runTypecheckProjects,
    selectTypecheckProjects,
    type TypecheckProject
} from './run-typecheck'

describe('run-typecheck', () => {
    it('parses repeated and comma-separated --filter flags and rejects unknown packages', () => {
        expect(parseTypecheckArgs([])).toEqual({ filters: [], help: false })
        expect(parseTypecheckArgs(['--filter=hub'])).toEqual({ filters: ['hub'], help: false })
        expect(parseTypecheckArgs(['--filter=hub,web', '--filter', 'shared'])).toEqual({
            filters: ['hub', 'web', 'shared'],
            help: false
        })
        expect(parseTypecheckArgs(['--help'])).toEqual({ filters: [], help: true })

        expect(() => parseTypecheckArgs(['--filter=unknown'])).toThrow(/Unknown typecheck package/)
        expect(() => parseTypecheckArgs(['--filter='])).toThrow(/Empty --filter/)
        expect(() => parseTypecheckArgs(['--bogus'])).toThrow(/Unknown option/)
    })

    it('selects all 6 projects by default and preserves canonical order when filtered', () => {
        expect(selectTypecheckProjects([]).map((p) => p.name)).toEqual([
            'shared',
            'cli',
            'hub',
            'web',
            'relay',
            'verify'
        ])
        expect(selectTypecheckProjects(['verify', 'hub']).map((p) => p.name)).toEqual([
            'hub',
            'verify'
        ])
    })

    it('executes projects concurrently and collects failures without dropping remaining results', async () => {
        const active: string[] = []
        let maxConcurrent = 0
        const started: string[] = []
        const resolvers = new Map<string, () => void>()

        const subset: TypecheckProject[] = TYPECHECK_PROJECTS.slice(0, 3)
        const runPromise = runTypecheckProjects({
            root: '/virtual-repo',
            projects: subset,
            runner: async (project) => {
                active.push(project.name)
                started.push(project.name)
                maxConcurrent = Math.max(maxConcurrent, active.length)
                await new Promise<void>((resolve) => {
                    resolvers.set(project.name, resolve)
                })
                active.splice(active.indexOf(project.name), 1)
                if (project.name === 'cli') {
                    return {
                        project,
                        exitCode: 2,
                        durationMs: 1200,
                        stdout: 'src/index.ts(1,1): error TS2322: Type mismatch',
                        stderr: ''
                    }
                }
                return {
                    project,
                    exitCode: 0,
                    durationMs: 800,
                    stdout: '',
                    stderr: ''
                }
            }
        })

        // All 3 runners should have started concurrently before any resolves.
        await Promise.resolve()
        expect(started).toEqual(['shared', 'cli', 'hub'])
        expect(maxConcurrent).toBe(3)

        for (const release of resolvers.values()) {
            release()
        }

        const summary = await runPromise
        expect(summary.failed.map((f) => f.project.name)).toEqual(['cli'])
        expect(summary.sumMs).toBe(2800)

        const report = formatTypecheckReport(summary)
        expect(report.stdout).toContain('PASS  shared')
        expect(report.stdout).toContain('FAIL  cli')
        expect(report.stdout).toContain('PASS  hub')
        expect(report.stdout).toContain('Typecheck failed (2/3)')
        expect(report.stderr).toContain('typecheck:cli failed (exit 2)')
        expect(report.stderr).toContain('error TS2322')
    })
})
