import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMessage } from '@/agent/types'

const constructorCalls: Array<Record<string, unknown>> = []

vi.mock('@/agent/backends/acp', async () => {
    const actual = await vi.importActual<typeof import('@/agent/backends/acp')>('@/agent/backends/acp')
    return {
        ...actual,
        AcpSdkBackend: vi.fn().mockImplementation(function (
            this: unknown,
            opts: Record<string, unknown>
        ) {
            constructorCalls.push(opts)
            return { __opts: opts }
        })
    }
})

import { AcpMessageHandler, type AcpTextChunkMode } from '@/agent/backends/acp'
import {
    AGY_FORCE_FILE_TOKEN_STORAGE_ENV,
    alternateAgyTokenStorage,
    buildAgyAcpEnv,
    createAgyAcpBackend
} from './agyAcpBackend'

// agy streams agent_message_chunk as pure deltas (verified against agy 1.5.3),
// so the repeated digit at the chunk boundary must not be read as an overlap.
function assemble(chunks: string[], textChunkMode: AcpTextChunkMode | undefined): string {
    const messages: AgentMessage[] = []
    const handler = new AcpMessageHandler((message) => messages.push(message), { textChunkMode })
    for (const text of chunks) {
        handler.handleUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
        })
    }
    handler.flushText()
    return messages.map((message) => (message.type === 'text' ? message.text : '')).join('')
}

function configuredMode(): AcpTextChunkMode | undefined {
    constructorCalls.length = 0
    createAgyAcpBackend()
    expect(constructorCalls).toHaveLength(1)
    return constructorCalls[0]?.textChunkMode as AcpTextChunkMode | undefined
}

describe('createAgyAcpBackend text chunk assembly', () => {
    beforeEach(() => {
        constructorCalls.length = 0
    })

    it('keeps the repeated 8 when a number is split across chunks', () => {
        expect(assemble(['Call 73-8', '800 now'], configuredMode())).toBe('Call 73-8800 now')
    })

    it('keeps repeated characters at chunk boundaries (agy 1.5.3 capture)', () => {
        expect(assemble(
            ['73-8800 880', '0 5566 qq rr 3322 ee'],
            configuredMode()
        )).toBe('73-8800 8800 5566 qq rr 3322 ee')
        expect(assemble(
            ['8800 9999 33322', '2 ababab', ' ab', 'ab'],
            configuredMode()
        )).toBe('8800 9999 333222 ababab abab')
    })

    it('sets the delta text chunk mode explicitly', () => {
        expect(configuredMode()).toBe('delta')
    })

    it('forwards wrapSpawn and --disable-telemetry for sandboxed bugfix sessions', () => {
        const wrapSpawn = vi.fn((spec) => spec)
        createAgyAcpBackend({ wrapSpawn, disableTelemetry: true })
        expect(constructorCalls[0]).toMatchObject({
            args: ['acp', '--disable-telemetry'],
            wrapSpawn
        })
    })
})

describe('buildAgyAcpEnv', () => {
    it('preserves SSH session markers so agy uses the same file token storage as the terminal', () => {
        const env = buildAgyAcpEnv({
            PATH: '/usr/bin',
            HOME: '/tmp/test-home',
            DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus',
            SSH_CLIENT: '10.0.0.1 12345 22',
            SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22',
            SSH_TTY: '/dev/pts/0',
            SSH_AUTH_SOCK: '/tmp/ssh-agent.sock'
        })

        expect(env.SSH_CLIENT).toBe('10.0.0.1 12345 22')
        expect(env.SSH_CONNECTION).toBe('10.0.0.1 12345 10.0.0.2 22')
        expect(env.SSH_TTY).toBe('/dev/pts/0')
        expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
        expect(env.GEMINI_FORCE_FILE_STORAGE).toBeUndefined()
        expect(env[AGY_FORCE_FILE_TOKEN_STORAGE_ENV]).toBeUndefined()
    })

    it('sets AGY_CLI_FORCE_FILE_TOKEN_STORAGE in file storage mode and strips SSH markers in keyring mode', () => {
        const source = {
            PATH: '/usr/bin',
            SSH_CLIENT: '10.0.0.1 12345 22',
            SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22',
            SSH_TTY: '/dev/pts/0',
            SSH_AUTH_SOCK: '/tmp/ssh-agent.sock'
        }

        const fileEnv = buildAgyAcpEnv(source, { tokenStorage: 'file' })
        expect(fileEnv[AGY_FORCE_FILE_TOKEN_STORAGE_ENV]).toBe('true')
        expect(fileEnv.SSH_CONNECTION).toBe('10.0.0.1 12345 10.0.0.2 22')

        const keyringEnv = buildAgyAcpEnv(
            { ...source, [AGY_FORCE_FILE_TOKEN_STORAGE_ENV]: 'true' },
            { tokenStorage: 'keyring' }
        )
        expect(keyringEnv[AGY_FORCE_FILE_TOKEN_STORAGE_ENV]).toBeUndefined()
        expect(keyringEnv.SSH_CLIENT).toBeUndefined()
        expect(keyringEnv.SSH_CONNECTION).toBeUndefined()
        expect(keyringEnv.SSH_TTY).toBeUndefined()
        expect(keyringEnv.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    })

    it('strips host DUGONG_HOME, DB_PATH, and hub management vars before spawning agy', () => {
        const env = buildAgyAcpEnv({
            PATH: '/usr/bin',
            HOME: '/home/user',
            DUGONG_HOME: '/home/user/.dugong-prod',
            DB_PATH: '/home/user/.dugong-prod/dugong.db',
            HAPI_HOME: '/home/user/.hapi',
            DUGONG_DEPLOY_CONFIG: '/home/user/deploy.json',
            DUGONG_BUG_INTAKE_TOKEN: 'secret',
            DUGONG_GOAL_LEAD: 'lead-1',
            DUGONG_SESSION_ID: 'sess-1',
            DUGONG_API_URL: 'http://127.0.0.1:3008'
        })

        expect(env.DUGONG_HOME).toBeUndefined()
        expect(env.DB_PATH).toBeUndefined()
        expect(env.HAPI_HOME).toBeUndefined()
        expect(env.DUGONG_DEPLOY_CONFIG).toBeUndefined()
        expect(env.DUGONG_BUG_INTAKE_TOKEN).toBeUndefined()
        expect(env.DUGONG_GOAL_LEAD).toBeUndefined()
        expect(env.DUGONG_SESSION_ID).toBe('sess-1')
        expect(env.DUGONG_API_URL).toBe('http://127.0.0.1:3008')
    })

    it('chooses the alternate token storage only when viable and respects explicit env overrides', () => {
        const fakeHome = mkdtempSync(join(tmpdir(), 'agy-backend-env-'))
        try {
            expect(alternateAgyTokenStorage('default', { HOME: fakeHome })).toBeNull()

            mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true })
            writeFileSync(join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'dummy')

            expect(alternateAgyTokenStorage('default', { HOME: fakeHome })).toBe('file')
            expect(alternateAgyTokenStorage('default', {
                HOME: fakeHome,
                [AGY_FORCE_FILE_TOKEN_STORAGE_ENV]: 'true'
            })).toBeNull()
            expect(alternateAgyTokenStorage('default', {
                HOME: fakeHome,
                SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22',
                DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus'
            })).toBe('keyring')
        } finally {
            rmSync(fakeHome, { recursive: true, force: true })
        }
    })
})
