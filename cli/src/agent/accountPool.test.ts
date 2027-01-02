import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    addManagedAccount,
    getAccountPoolStatus,
    listProviderAccounts,
    MANAGED_ACCOUNT_ID_ENV,
    prepareManagedAccountForLaunch,
    recordAccountCooldown,
    removeManagedAccount,
    selectHealthyAccountForLaunch,
    setActiveAccount,
    setAutoHotSwap,
    SYSTEM_DEFAULT_ACCOUNT_ID
} from './accountPool'

function createTempSandbox(): { root: string; baseDir: string; hostHomeDir: string } {
    const root = mkdtempSync(join(tmpdir(), 'dugong-account-pool-'))
    const baseDir = join(root, 'accounts')
    const hostHomeDir = join(root, 'host-home')
    mkdirSync(hostHomeDir, { recursive: true })
    return { root, baseDir, hostHomeDir }
}

function writeCodexAuth(dir: string, token = 'tok-valid'): void {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: token } }), 'utf8')
}

function writeClaudeAuth(dir: string, token = 'claude-tok'): void {
    writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }), 'utf8')
}

describe('accountPool', () => {
    let sandbox: { root: string; baseDir: string; hostHomeDir: string }

    beforeEach(() => {
        sandbox = createTempSandbox()
    })

    afterEach(() => {
        try {
            // Restore readable permissions before cleanup in case a test chmod'd a file to 0o000.
            const codexConfig = join(sandbox.hostHomeDir, '.codex', 'config.toml')
            if (existsSync(codexConfig)) chmodSync(codexConfig, 0o600)
        } catch {
            // ignore
        }
        rmSync(sandbox.root, { recursive: true, force: true })
    })

    it('is zero-intrusion when no managed accounts exist', () => {
        const selection = selectHealthyAccountForLaunch({
            provider: 'codex',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })

        expect(selection).toMatchObject({
            accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
            homeDir: null,
            envPatch: {},
            hotSwappedFrom: null,
            allCoolingDown: false,
            reason: 'no_managed_accounts'
        })
        expect(existsSync(join(sandbox.baseDir, 'registry.json'))).toBe(false)
    })

    it('creates isolated 0o700 account dir and 0o600 registry without touching host default credentials', () => {
        const hostCodexDir = join(sandbox.hostHomeDir, '.codex')
        mkdirSync(hostCodexDir, { recursive: true })
        const hostConfig = 'model = "gpt-5.4"\napproval_policy = "on-request"\n'
        const hostAuth = JSON.stringify({ tokens: { access_token: 'host-secret-token' } })
        const hostCreds = JSON.stringify({ mcp: { secret: 'do-not-copy' } })
        writeFileSync(join(hostCodexDir, 'config.toml'), hostConfig, 'utf8')
        writeFileSync(join(hostCodexDir, 'auth.json'), hostAuth, 'utf8')
        writeFileSync(join(hostCodexDir, '.credentials.json'), hostCreds, 'utf8')

        const added = addManagedAccount({
            provider: 'codex',
            label: 'Work Account',
            id: 'work-1',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: 1_770_000_000_000
        })

        expect(added.account.id).toBe('work-1')
        expect(added.account.homeDir).toBe(join(sandbox.baseDir, 'codex', 'work-1'))
        expect(added.mirror.mirrored).toBe(true)
        expect(readFileSync(join(added.account.homeDir, 'config.toml'), 'utf8')).toBe(hostConfig)

        // Never copy host auth.json or .credentials.json into managed home.
        expect(existsSync(join(added.account.homeDir, 'auth.json'))).toBe(false)
        expect(existsSync(join(added.account.homeDir, '.credentials.json'))).toBe(false)

        // Host default files remain completely untouched.
        expect(readFileSync(join(hostCodexDir, 'auth.json'), 'utf8')).toBe(hostAuth)
        expect(readFileSync(join(hostCodexDir, '.credentials.json'), 'utf8')).toBe(hostCreds)
        expect(readFileSync(join(hostCodexDir, 'config.toml'), 'utf8')).toBe(hostConfig)

        // Check strict POSIX permissions on Linux/macOS.
        if (process.platform !== 'win32') {
            expect(statSync(added.account.homeDir).mode & 0o777).toBe(0o700)
            expect(statSync(join(sandbox.baseDir, 'registry.json')).mode & 0o777).toBe(0o600)
            expect(statSync(join(added.account.homeDir, 'config.toml')).mode & 0o777).toBe(0o600)
        }
    })

    it('preserves last successfully mirrored config when host config is missing, empty, or invalid', () => {
        const hostCodexDir = join(sandbox.hostHomeDir, '.codex')
        const hostClaudeDir = join(sandbox.hostHomeDir, '.claude')
        mkdirSync(hostCodexDir, { recursive: true })
        mkdirSync(hostClaudeDir, { recursive: true })
        writeFileSync(join(hostCodexDir, 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')
        writeFileSync(join(hostClaudeDir, 'settings.json'), JSON.stringify({ includeCoAuthoredBy: false }), 'utf8')
        writeFileSync(join(hostClaudeDir, '.credentials.json'), JSON.stringify({ secret: 'host-only' }), 'utf8')

        const codexAcct = addManagedAccount({
            provider: 'codex',
            label: 'Codex A',
            id: 'codex-a',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })
        const claudeAcct = addManagedAccount({
            provider: 'claude',
            label: 'Claude A',
            id: 'claude-a',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })
        expect(existsSync(join(claudeAcct.account.homeDir, '.credentials.json'))).toBe(false)
        expect(JSON.parse(readFileSync(join(claudeAcct.account.homeDir, 'settings.json'), 'utf8'))).toEqual({
            includeCoAuthoredBy: false
        })

        // Empty Codex source file must NOT overwrite previous mirrored config.toml.
        writeFileSync(join(hostCodexDir, 'config.toml'), '   \n', 'utf8')
        const warnings: string[] = []
        const emptyMirror = prepareManagedAccountForLaunch({
            provider: 'codex',
            accountId: codexAcct.account.id,
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            warn: (msg) => warnings.push(msg)
        })
        expect(emptyMirror.mirror?.mirrored).toBe(false)
        expect(emptyMirror.mirror?.preservedPrevious).toBe(true)
        expect(warnings.some((msg) => msg.includes('empty'))).toBe(true)
        expect(readFileSync(join(codexAcct.account.homeDir, 'config.toml'), 'utf8')).toBe('model = "gpt-5.4"\n')

        // Missing source file must also keep previous mirrored config.toml.
        rmSync(join(hostCodexDir, 'config.toml'))
        const missingMirror = prepareManagedAccountForLaunch({
            provider: 'codex',
            accountId: codexAcct.account.id,
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            warn: (msg) => warnings.push(msg)
        })
        expect(missingMirror.mirror?.mirrored).toBe(false)
        expect(missingMirror.mirror?.preservedPrevious).toBe(true)
        expect(readFileSync(join(codexAcct.account.homeDir, 'config.toml'), 'utf8')).toBe('model = "gpt-5.4"\n')

        // Invalid JSON in host Claude settings.json must NOT overwrite previous settings.json.
        writeFileSync(join(hostClaudeDir, 'settings.json'), '{not-valid-json', 'utf8')
        const invalidClaudeMirror = prepareManagedAccountForLaunch({
            provider: 'claude',
            accountId: claudeAcct.account.id,
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            warn: (msg) => warnings.push(msg)
        })
        expect(invalidClaudeMirror.mirror?.mirrored).toBe(false)
        expect(invalidClaudeMirror.mirror?.preservedPrevious).toBe(true)
        expect(JSON.parse(readFileSync(join(claudeAcct.account.homeDir, 'settings.json'), 'utf8'))).toEqual({
            includeCoAuthoredBy: false
        })
    })

    it('records quota cooldowns accurately and ignores invalid or expired timestamps', () => {
        const nowMs = 1_770_000_000_000
        const acct = addManagedAccount({
            provider: 'codex',
            label: 'Primary',
            id: 'acct-1',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        writeCodexAuth(acct.account.homeDir)

        // Past / invalid timestamps are ignored.
        expect(recordAccountCooldown('codex', 'acct-1', nowMs - 1000, 'expired', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        }).recorded).toBe(false)
        expect(recordAccountCooldown('codex', 'acct-1', Number.NaN, 'invalid', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        }).recorded).toBe(false)

        // Match by isolated CODEX_HOME directory path.
        const resetsAt = nowMs + 180_000
        const recorded = recordAccountCooldown('codex', acct.account.homeDir, resetsAt, '5h', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        expect(recorded).toEqual({ recorded: true, accountId: 'acct-1', cooldownUntilMs: resetsAt })

        const listed = listProviderAccounts({
            provider: 'codex',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        const entry = listed.providers[0]?.accounts.find((item) => item.id === 'acct-1')
        expect(entry?.cooldownUntilMs).toBe(resetsAt)
        expect(entry?.cooldownRemainingMs).toBe(180_000)
        expect(entry?.cooldownReason).toBe('5h')
    })

    it('hot-swaps by priority and least-recently-used when active account is cooling down, and stops safely when all cool down', () => {
        const nowMs = 1_770_000_000_000
        const a1 = addManagedAccount({
            provider: 'codex',
            label: 'A1',
            id: 'acct-1',
            priority: 10,
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        const a2 = addManagedAccount({
            provider: 'codex',
            label: 'A2',
            id: 'acct-2',
            priority: 20,
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: nowMs + 10
        })
        const a3 = addManagedAccount({
            provider: 'codex',
            label: 'A3',
            id: 'acct-3',
            priority: 20,
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: nowMs + 20
        })
        const unauth = addManagedAccount({
            provider: 'codex',
            label: 'Unauth',
            id: 'acct-unauth',
            priority: 1,
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: nowMs + 30
        })
        writeCodexAuth(a1.account.homeDir)
        writeCodexAuth(a2.account.homeDir)
        writeCodexAuth(a3.account.homeDir)
        // Leave acct-unauth with an empty JSON object -> must be treated as not auth-ready.
        writeFileSync(join(unauth.account.homeDir, 'auth.json'), '{}', 'utf8')

        setActiveAccount('codex', 'acct-1', { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir })

        // Healthy active account is preferred directly.
        const initial = selectHealthyAccountForLaunch({
            provider: 'codex',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        expect(initial).toMatchObject({
            accountId: 'acct-1',
            hotSwappedFrom: null,
            reason: 'preferred_healthy',
            envPatch: {
                CODEX_HOME: a1.account.homeDir,
                [MANAGED_ACCOUNT_ID_ENV]: 'acct-1'
            }
        })

        // Mark acct-2 recently used so acct-3 is older (LRU).
        prepareManagedAccountForLaunch({
            provider: 'codex',
            accountId: 'acct-2',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: nowMs + 500
        })

        // Put active acct-1 into cooldown -> skips unauth (priority 1) and picks acct-3 (same priority 20, LRU over acct-2).
        recordAccountCooldown('codex', 'acct-1', nowMs + 300_000, 'five_hour', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        const swapped = selectHealthyAccountForLaunch({
            provider: 'codex',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        expect(swapped).toMatchObject({
            accountId: 'acct-3',
            hotSwappedFrom: 'acct-1',
            reason: 'hot_swapped',
            envPatch: {
                CODEX_HOME: a3.account.homeDir,
                [MANAGED_ACCOUNT_ID_ENV]: 'acct-3'
            }
        })

        // Cool down acct-2 and acct-3 as well (host default has no auth) -> allCoolingDown with earliest reset.
        recordAccountCooldown('codex', 'acct-2', nowMs + 120_000, 'five_hour', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        recordAccountCooldown('codex', 'acct-3', nowMs + 240_000, 'five_hour', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        const exhausted = selectHealthyAccountForLaunch({
            provider: 'codex',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        expect(exhausted).toMatchObject({
            accountId: null,
            hotSwappedFrom: null,
            allCoolingDown: true,
            earliestResetAtMs: nowMs + 120_000,
            reason: 'all_cooling_down'
        })

        // Disabling autoHotSwap prevents automatic switching even when a healthy backup exists.
        setAutoHotSwap(false, { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir })
        const disabledSwap = selectHealthyAccountForLaunch({
            provider: 'codex',
            requireHotSwap: true,
            excludeAccountIds: ['acct-1'],
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: nowMs + 150_000
        })
        expect(disabledSwap).toMatchObject({
            accountId: null,
            autoHotSwap: false,
            reason: 'auto_hotswap_disabled'
        })
    })

    it('supports Claude CLAUDE_CONFIG_DIR isolation, transcript mirroring on hot-swap, and safe path-validated removal', () => {
        const nowMs = 1_770_000_000_000
        const hostClaudeDir = join(sandbox.hostHomeDir, '.claude')
        mkdirSync(hostClaudeDir, { recursive: true })
        writeFileSync(join(hostClaudeDir, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8')

        const c1 = addManagedAccount({
            provider: 'claude',
            label: 'Claude One',
            id: 'claude-1',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        const c2 = addManagedAccount({
            provider: 'claude',
            label: 'Claude Two',
            id: 'claude-2',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: nowMs + 1
        })
        writeClaudeAuth(c1.account.homeDir, 'tok-1')
        writeClaudeAuth(c2.account.homeDir, 'tok-2')

        // Seed a session transcript in claude-1 and mirror only that transcript to claude-2 on hot-swap.
        const projectDir = join(c1.account.homeDir, 'projects', '-workspace-demo')
        mkdirSync(projectDir, { recursive: true })
        writeFileSync(join(projectDir, 'sess-abc.jsonl'), '{"type":"user"}\n', 'utf8')

        const prepared = prepareManagedAccountForLaunch({
            provider: 'claude',
            accountId: 'claude-2',
            sourceAccountId: 'claude-1',
            resumeSessionId: 'sess-abc',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: nowMs + 10
        })
        expect(prepared.transcriptMirrored).toBe(true)
        expect(readFileSync(join(c2.account.homeDir, 'projects', '-workspace-demo', 'sess-abc.jsonl'), 'utf8')).toBe('{"type":"user"}\n')
        // Credentials must remain strictly isolated between accounts.
        expect(JSON.parse(readFileSync(join(c2.account.homeDir, '.credentials.json'), 'utf8'))).toEqual({
            claudeAiOauth: { accessToken: 'tok-2' }
        })

        // Status reflects healthy accounts and hotSwapReady.
        setActiveAccount('claude', 'claude-1', { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir })
        const status = getAccountPoolStatus({ baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir, nowMs })
        expect(status.providers.claude.healthyManaged).toBe(2)
        expect(status.providers.claude.hotSwapReady).toBe(true)

        // Path traversal and reserved IDs are rejected by removeManagedAccount.
        expect(() => removeManagedAccount('claude', '../.claude', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })).toThrow()
        expect(() => removeManagedAccount('claude', SYSTEM_DEFAULT_ACCOUNT_ID, {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })).toThrow()
        expect(() => removeManagedAccount('claude', 'default', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })).toThrow()

        // Symlink account dir is refused before deletion.
        const escapedDir = join(sandbox.root, 'outside-target')
        mkdirSync(escapedDir, { recursive: true })
        const symlinkAccountDir = join(sandbox.baseDir, 'claude', 'symlink-acct')
        symlinkSync(escapedDir, symlinkAccountDir)
        expect(() => removeManagedAccount('claude', 'symlink-acct', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })).toThrow(/symbolic link/i)
        expect(existsSync(escapedDir)).toBe(true)

        // Valid removal cleans only the managed account dir and resets active to system-default.
        const removed = removeManagedAccount('claude', 'claude-1', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir
        })
        expect(removed.activeAccountId).toBe(SYSTEM_DEFAULT_ACCOUNT_ID)
        expect(existsSync(c1.account.homeDir)).toBe(false)
        expect(existsSync(c2.account.homeDir)).toBe(true)
        expect(existsSync(hostClaudeDir)).toBe(true)
    })

    it('uses authenticated host default as fallback when managed account cools down, and swaps back when host default cools down', () => {
        const nowMs = 1_770_000_000_000
        const hostCodexDir = join(sandbox.hostHomeDir, '.codex')
        mkdirSync(hostCodexDir, { recursive: true })
        writeCodexAuth(hostCodexDir, 'host-tok')

        const acct = addManagedAccount({
            provider: 'codex',
            label: 'Managed One',
            id: 'managed-1',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        writeCodexAuth(acct.account.homeDir, 'managed-tok')
        setActiveAccount('codex', 'managed-1', { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir })

        // Cool down managed-1 -> falls back to authenticated system-default.
        recordAccountCooldown('codex', 'managed-1', nowMs + 120_000, 'five_hour', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        const fallback = selectHealthyAccountForLaunch({
            provider: 'codex',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs
        })
        expect(fallback).toMatchObject({
            accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
            hotSwappedFrom: 'managed-1',
            envPatch: {},
            reason: 'hot_swapped'
        })

        // Switch active to system-default, cool it down after managed-1 resets -> swaps to managed-1.
        setActiveAccount('codex', 'default', { baseDir: sandbox.baseDir, hostHomeDir: sandbox.hostHomeDir })
        const laterMs = nowMs + 200_000
        recordAccountCooldown('codex', SYSTEM_DEFAULT_ACCOUNT_ID, laterMs + 180_000, 'five_hour', {
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: laterMs
        })
        const swapToManaged = selectHealthyAccountForLaunch({
            provider: 'codex',
            baseDir: sandbox.baseDir,
            hostHomeDir: sandbox.hostHomeDir,
            nowMs: laterMs
        })
        expect(swapToManaged).toMatchObject({
            accountId: 'managed-1',
            hotSwappedFrom: SYSTEM_DEFAULT_ACCOUNT_ID,
            reason: 'hot_swapped'
        })
    })
})
