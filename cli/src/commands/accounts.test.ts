import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordAccountCooldown, SYSTEM_DEFAULT_ACCOUNT_ID } from '@/agent/accountPool'
import { runAccountsCommandForTests } from './accounts'
import { resolveCommand } from './registry'

function stripAnsi(value: string): string {
    return value.replace(/\u001B\[[0-9;]*m/g, '')
}

describe('dugong accounts CLI command', () => {
    let root: string
    let baseDir: string
    let hostHomeDir: string

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'dugong-accounts-cli-'))
        baseDir = join(root, 'accounts')
        hostHomeDir = join(root, 'host')
        mkdirSync(join(hostHomeDir, '.codex'), { recursive: true })
        mkdirSync(join(hostHomeDir, '.claude'), { recursive: true })
        writeFileSync(join(hostHomeDir, '.codex', 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')
        writeFileSync(join(hostHomeDir, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8')
    })

    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    async function runCli(
        args: string[],
        overrides?: { nowMs?: number; runLogin?: (provider: 'codex' | 'claude', homeDir: string) => number }
    ): Promise<string> {
        const lines: string[] = []
        await runAccountsCommandForTests(args, {
            baseDir,
            hostHomeDir,
            nowMs: overrides?.nowMs ?? 1_770_000_000_000,
            writeOut: (line) => lines.push(line),
            runLogin: overrides?.runLogin
        })
        return stripAnsi(lines.join('\n'))
    }

    it('registers accounts command in CLI registry', () => {
        const resolved = resolveCommand(['accounts', 'status', '--json'])
        expect(resolved.command.name).toBe('accounts')
        expect(resolved.context.commandArgs).toEqual(['status', '--json'])
    })

    it('supports add (without --login and with --login), list, use, status, hotswap, and remove with text and --json outputs', async () => {
        const nowMs = 1_770_000_000_000

        // 1. Add Codex account without --login -> prints login command guide.
        const addOut = await runCli(['add', 'codex', 'Work Codex', '--id', 'work-codex'], { nowMs })
        expect(addOut).toContain('Added codex account "work-codex"')
        expect(addOut).toContain('CODEX_HOME=')
        expect(addOut).toContain('codex login')

        // 2. Add Claude account with --login and --json -> invokes isolated login hook.
        const loginSpy = vi.fn((provider: 'codex' | 'claude', homeDir: string) => {
            expect(provider).toBe('claude')
            writeFileSync(join(homeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-ok' } }), 'utf8')
            return 0
        })
        const addJsonRaw = await runCli(['add', 'claude', 'Team Claude', '--id', 'team-claude', '--login', '--json'], {
            nowMs,
            runLogin: loginSpy
        })
        expect(loginSpy).toHaveBeenCalledOnce()
        const addJson = JSON.parse(addJsonRaw) as {
            account: { id: string; provider: string; homeDir: string }
            loginExecuted: boolean
            loginExitCode: number
        }
        expect(addJson.account.id).toBe('team-claude')
        expect(addJson.loginExecuted).toBe(true)
        expect(addJson.loginExitCode).toBe(0)

        // Add auth.json + second Codex account and record cooldown on work-codex.
        const workCodexHome = join(baseDir, 'codex', 'work-codex')
        writeFileSync(join(workCodexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-1' } }), 'utf8')
        await runCli(['add', 'codex', 'Backup Codex', '--id', 'backup-codex', '--json'], { nowMs })
        writeFileSync(join(baseDir, 'codex', 'backup-codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-2' } }), 'utf8')
        recordAccountCooldown('codex', 'work-codex', nowMs + 90_000, 'five_hour', { baseDir, hostHomeDir, nowMs })

        // 3. Switch active account via `use`.
        const useJson = JSON.parse(await runCli(['use', 'codex', 'work-codex', '--json'], { nowMs })) as {
            activeAccountId: string
            provider: string
        }
        expect(useJson).toEqual({ activeAccountId: 'work-codex', provider: 'codex' })

        // 4. `list --provider codex --json` shows active, auth readiness, cooldown remaining, and autoHotSwap.
        const listJson = JSON.parse(await runCli(['list', '--provider', 'codex', '--json'], { nowMs })) as {
            autoHotSwap: boolean
            providers: Array<{
                provider: string
                activeAccountId: string
                accounts: Array<{ id: string; active: boolean; authReady: boolean; cooldownRemainingMs: number }>
            }>
        }
        expect(listJson.autoHotSwap).toBe(true)
        expect(listJson.providers).toHaveLength(1)
        const codexList = listJson.providers[0]!
        expect(codexList.activeAccountId).toBe('work-codex')
        expect(codexList.accounts.find((item) => item.id === 'work-codex')).toMatchObject({
            active: true,
            authReady: true,
            cooldownRemainingMs: 90_000
        })
        expect(codexList.accounts.find((item) => item.id === 'backup-codex')).toMatchObject({
            active: false,
            authReady: true,
            cooldownRemainingMs: 0
        })

        // 5. `status --json` reports healthy managed counts and hotSwapReady.
        const statusJson = JSON.parse(await runCli(['status', '--json'], { nowMs })) as {
            autoHotSwap: boolean
            providers: {
                codex: { totalManaged: number; healthyManaged: number; coolingDownCount: number; hotSwapReady: boolean }
                claude: { totalManaged: number; healthyManaged: number; hotSwapReady: boolean }
            }
        }
        expect(statusJson.autoHotSwap).toBe(true)
        expect(statusJson.providers.codex).toMatchObject({
            totalManaged: 2,
            healthyManaged: 1,
            coolingDownCount: 1,
            hotSwapReady: true
        })
        expect(statusJson.providers.claude).toMatchObject({
            totalManaged: 1,
            healthyManaged: 1,
            hotSwapReady: true
        })

        // 6. `hotswap off` / `hotswap on` toggles autoHotSwap.
        const offJson = JSON.parse(await runCli(['hotswap', 'off', '--json'], { nowMs })) as { autoHotSwap: boolean }
        expect(offJson.autoHotSwap).toBe(false)
        const statusAfterOff = JSON.parse(await runCli(['status', '--json'], { nowMs })) as {
            autoHotSwap: boolean
            providers: { codex: { hotSwapReady: boolean } }
        }
        expect(statusAfterOff.autoHotSwap).toBe(false)
        expect(statusAfterOff.providers.codex.hotSwapReady).toBe(false)

        const onOut = await runCli(['hotswap', 'on'], { nowMs })
        expect(onOut).toContain('Auto hot-swap is now on')

        // 7. `use codex default` switches back to system-default.
        const useDefaultOut = await runCli(['use', 'codex', 'default'], { nowMs })
        expect(useDefaultOut).toContain(SYSTEM_DEFAULT_ACCOUNT_ID)

        // 8. `remove codex work-codex --json` deletes only the isolated directory.
        const removeJson = JSON.parse(await runCli(['remove', 'codex', 'work-codex', '--json'], { nowMs })) as {
            removedId: string
            removedDir: string
            activeAccountId: string
        }
        expect(removeJson.removedId).toBe('work-codex')
        expect(existsSync(workCodexHome)).toBe(false)
        expect(existsSync(join(baseDir, 'codex', 'backup-codex'))).toBe(true)
        expect(existsSync(join(hostHomeDir, '.codex', 'config.toml'))).toBe(true)
    })

    it('rejects invalid provider, unknown subcommand, and unsafe removal targets', async () => {
        await expect(runCli(['unknown-cmd'])).rejects.toThrow(/Unknown accounts subcommand/i)
        await expect(runCli(['add', 'gemini', 'Unsupported'])).rejects.toThrow(/Invalid provider/i)
        await expect(runCli(['remove', 'codex', '../.codex'])).rejects.toThrow(/Invalid account id/i)
        await expect(runCli(['hotswap', 'maybe'])).rejects.toThrow(/Usage: dugong accounts hotswap/i)
    })
})
