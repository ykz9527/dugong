import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHookSettings, generateHookSettingsFile } from './generateHookSettings'
import { resolveHookEndpointFilePath } from './hookEndpointFile'

describe('buildHookSettings', () => {
    it('registers only SessionStart by default', () => {
        const settings = buildHookSettings('forward-cmd')
        expect(Object.keys(settings.hooks)).toEqual(['SessionStart'])
        expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('forward-cmd')
    })

    it('adds permission-mode-carrying hooks when trackPermissionMode is set', () => {
        const settings = buildHookSettings('forward-cmd', undefined, true)
        expect(settings.hooks.UserPromptSubmit?.[0].hooks[0].command).toBe('forward-cmd')
        expect(settings.hooks.PreToolUse?.[0].matcher).toBe('*')
        expect(settings.hooks.PreToolUse?.[0].hooks[0].command).toBe('forward-cmd')
    })
})

describe('buildHookSettings PTY approvals', () => {
    it('adds a long-lived PreToolUse hook when includePreToolUse is set', () => {
        const settings = buildHookSettings('forward-cmd', undefined, false, true)
        expect(settings.hooks.PreToolUse?.[0].matcher).toBe('*')
        expect(settings.hooks.PreToolUse?.[0].hooks[0]).toEqual({
            type: 'command',
            command: 'forward-cmd',
            timeout: 3600
        })
    })
})

describe('generateHookSettingsFile', () => {
    let tempDir: string

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'dugong-hook-settings-'))
    })

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true })
    })

    it('includes --endpoint-file while retaining fallback --port and --token args', () => {
        const endpointFilePath = resolveHookEndpointFilePath('claude', 'sess-1', tempDir)
        const filePath = generateHookSettingsFile(4312, 'secret-tok', {
            filenamePrefix: 'session-hook',
            logLabel: 'test',
            endpointFilePath,
            hooksDir: tempDir
        })

        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
            hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> }
        }
        const command = parsed.hooks.SessionStart[0].hooks[0].command
        expect(command).toContain('--endpoint-file')
        expect(command).toContain(endpointFilePath)
        expect(command).toContain('--port 4312')
        expect(command).toContain('--token secret-tok')
    })

    it('skips rewriting and preserves mtime when generated settings are unchanged', () => {
        const endpointFilePath = resolveHookEndpointFilePath('claude', 'sess-idempotent', tempDir)
        const opts = {
            filenamePrefix: 'session-hook-idem',
            logLabel: 'test',
            endpointFilePath,
            hooksDir: tempDir
        }

        const firstPath = generateHookSettingsFile(4312, 'stable-tok', opts)
        const past = new Date(Date.now() - 60_000)
        utimesSync(firstPath, past, past)
        const before = statSync(firstPath)

        const secondPath = generateHookSettingsFile(4312, 'stable-tok', opts)
        expect(secondPath).toBe(firstPath)

        const after = statSync(secondPath)
        expect(after.mtimeMs).toBe(before.mtimeMs)
        expect(after.ino).toBe(before.ino)

        generateHookSettingsFile(4399, 'stable-tok', opts)
        const updated = readFileSync(secondPath, 'utf8')
        expect(updated).toContain('--port 4399')
    })

    it('isolates endpoint file paths across concurrent sessions', () => {
        const endpointA = resolveHookEndpointFilePath('claude', 'concurrent-a', tempDir)
        const endpointB = resolveHookEndpointFilePath('claude', 'concurrent-b', tempDir)
        expect(endpointA).not.toBe(endpointB)

        const fileA = generateHookSettingsFile(4101, 'tok-a', {
            filenamePrefix: 'session-hook-a',
            logLabel: 'test',
            endpointFilePath: endpointA,
            hooksDir: tempDir
        })
        const fileB = generateHookSettingsFile(4102, 'tok-b', {
            filenamePrefix: 'session-hook-b',
            logLabel: 'test',
            endpointFilePath: endpointB,
            hooksDir: tempDir
        })

        expect(readFileSync(fileA, 'utf8')).toContain(endpointA)
        expect(readFileSync(fileA, 'utf8')).not.toContain(endpointB)
        expect(readFileSync(fileB, 'utf8')).toContain(endpointB)
        expect(readFileSync(fileB, 'utf8')).not.toContain(endpointA)
    })
})
