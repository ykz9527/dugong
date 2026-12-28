import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    AGY_ONE_SHOT_SETTINGS,
    buildAgyOneShotAgentFile,
    buildAgyOneShotArgs,
    buildAgyOneShotEnv,
    parseAgyOneShotOutput,
    runAgyOneShot
} from './oneShot'

const tempDirs: string[] = []
afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('agy oneShot prompt helpers', () => {
    it('builds a tool-less custom agent file with the caller system prompt as body', () => {
        const content = buildAgyOneShotAgentFile('Return JSON only.')
        expect(content).toContain('name: oneshot')
        expect(content).toContain('tools: []')
        expect(content).toContain('mainAgent: true')
        expect(content.endsWith('\n---\nReturn JSON only.')).toBe(true)
    })

    it('builds non-interactive JSON args with deny-all tool permissions', () => {
        const args = buildAgyOneShotArgs({ model: 'gemini-4-carbon-low', timeoutSec: 120 })
        expect(args).toEqual([
            '--agent', 'oneshot',
            '--model', 'gemini-4-carbon-low',
            '--output-format', 'json',
            '--disable-slash-commands',
            '--print-timeout', '120s',
            '--settings', JSON.stringify(AGY_ONE_SHOT_SETTINGS)
        ])
        expect(AGY_ONE_SHOT_SETTINGS.permissions.deny).toEqual(expect.arrayContaining([
            'command(*)',
            'read_file(*)',
            'write_file(*)',
            'read_url(*)',
            'execute_url(*)',
            'search_web(*)',
            'mcp(*)'
        ]))
        expect(buildAgyOneShotArgs()).not.toContain('--model')
    })

    it('forces file token storage, isolates HOME/TMPDIR, and strips SSH and hub secrets', () => {
        const env = buildAgyOneShotEnv('/tmp/iso-home', '/tmp/iso-tmp', {
            PATH: '/usr/bin',
            SSH_CLIENT: '1.2.3.4',
            SSH_AUTH_SOCK: '/tmp/ssh.sock',
            CLI_API_TOKEN: 'secret',
            GH_TOKEN: 'gh',
            DUGONG_API_URL: 'http://127.0.0.1:3008',
            DUGONG_BUG_INTAKE_TOKEN: 'bug'
        })
        expect(env).toMatchObject({
            PATH: '/usr/bin',
            HOME: '/tmp/iso-home',
            TMPDIR: '/tmp/iso-tmp',
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true'
        })
        for (const key of ['SSH_CLIENT', 'SSH_AUTH_SOCK', 'CLI_API_TOKEN', 'GH_TOKEN', 'DUGONG_API_URL', 'DUGONG_BUG_INTAKE_TOKEN']) {
            expect(env).not.toHaveProperty(key)
        }
    })

    it('parses JSON response payloads and surfaces structured or exit errors', () => {
        const stdout = [
            'some status noise',
            JSON.stringify({ status: 'SUCCESS', response: '{"classification":"dugong_bug","summary":"x"}\n' })
        ].join('\n')
        expect(parseAgyOneShotOutput(stdout, '', 0)).toBe('{"classification":"dugong_bug","summary":"x"}\n')

        expect(() => parseAgyOneShotOutput(JSON.stringify({ status: 'ERROR', error: 'quota exceeded' }), '', 1))
            .toThrow('agy one-shot failed: quota exceeded')
        expect(() => parseAgyOneShotOutput(JSON.stringify({ status: 'SUCCESS', response: '   ' }), '', 0))
            .toThrow('agy returned no text (SUCCESS)')
        expect(() => parseAgyOneShotOutput('', 'authentication failed', 1))
            .toThrow('agy exited (1): authentication failed')
    })

    it('fails closed when the host Antigravity OAuth token is missing', async () => {
        const fakeHome = mkdtempSync(join(tmpdir(), 'agy-oneshot-noauth-'))
        tempDirs.push(fakeHome)
        await expect(runAgyOneShot({
            system: 'sys',
            prompt: 'hello',
            model: 'gemini-4-carbon-low',
            homeDir: fakeHome
        })).rejects.toThrow(/Antigravity OAuth token not found/)
    })
})
