import { randomBytes } from 'node:crypto'
import {
    chmodSync,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { resolveHapiHomeDir } from '@/configuration'
import { logger } from '@/ui/logger'

export const SYSTEM_DEFAULT_ACCOUNT_ID = 'system-default'
export const MANAGED_ACCOUNT_ID_ENV = 'DUGONG_MANAGED_ACCOUNT_ID'

export type AccountPoolProvider = 'codex' | 'claude'

const PROVIDERS: readonly AccountPoolProvider[] = ['codex', 'claude']
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const TRANSCRIPT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const RESERVED_ACCOUNT_IDS = new Set<string>([SYSTEM_DEFAULT_ACCOUNT_ID, 'default', '.', '..'])
const REGISTRY_FILE_NAME = 'registry.json'
const DEFAULT_PRIORITY = 100
const DIR_MODE = 0o700
const FILE_MODE = 0o600

interface ManagedAccountRecord {
    id: string
    label: string
    provider: AccountPoolProvider
    homeDir: string
    enabled: boolean
    /** Lower values have higher priority (default 100). */
    priority: number
    createdAt: number
    lastUsedAt: number | null
    cooldownUntilMs: number | null
    cooldownReason: string | null
}

interface ProviderPoolState {
    activeAccountId: string
    accounts: ManagedAccountRecord[]
    systemDefaultCooldownUntilMs: number | null
    systemDefaultCooldownReason: string | null
}

interface AccountPoolRegistry {
    version: 1
    autoHotSwap: boolean
    providers: Record<AccountPoolProvider, ProviderPoolState>
}

export interface AccountPoolOptions {
    baseDir?: string
    hostHomeDir?: string
    env?: NodeJS.ProcessEnv
    nowMs?: number
    warn?: (message: string) => void
}

interface ConfigMirrorResult {
    mirrored: boolean
    preservedPrevious: boolean
    sourcePath: string
    targetPath: string
    warning: string | null
}

export interface AccountListEntry {
    id: string
    label: string
    provider: AccountPoolProvider
    isSystemDefault: boolean
    active: boolean
    enabled: boolean
    priority: number | null
    homeDir: string
    authReady: boolean
    cooldownUntilMs: number | null
    cooldownRemainingMs: number
    cooldownReason: string | null
    createdAt: number | null
    lastUsedAt: number | null
}

export interface ProviderAccountList {
    provider: AccountPoolProvider
    activeAccountId: string
    accounts: AccountListEntry[]
}

export interface ProviderPoolStatusSummary {
    provider: AccountPoolProvider
    activeAccountId: string
    totalManaged: number
    enabledManaged: number
    healthyManaged: number
    coolingDownCount: number
    systemDefaultAuthReady: boolean
    systemDefaultCoolingDown: boolean
    earliestResetAtMs: number | null
    hotSwapReady: boolean
}

export interface AccountPoolStatusSummary {
    autoHotSwap: boolean
    providers: Record<AccountPoolProvider, ProviderPoolStatusSummary>
}

interface SelectAccountOptions extends AccountPoolOptions {
    provider: AccountPoolProvider
    preferredAccountId?: string | null
    excludeAccountIds?: readonly string[]
    requireHotSwap?: boolean
}

export interface AccountLaunchSelection {
    provider: AccountPoolProvider
    accountId: string | null
    homeDir: string | null
    envPatch: Record<string, string>
    hotSwappedFrom: string | null
    autoHotSwap: boolean
    allCoolingDown: boolean
    earliestResetAtMs: number | null
    cooldownUntilMs: number | null
    reason:
        | 'no_managed_accounts'
        | 'preferred_healthy'
        | 'hot_swapped'
        | 'auto_hotswap_disabled'
        | 'all_cooling_down'
        | 'no_alternate_available'
}

interface RecordCooldownResult {
    recorded: boolean
    accountId: string | null
    cooldownUntilMs: number | null
}

interface AddManagedAccountInput extends AccountPoolOptions {
    provider: AccountPoolProvider
    label: string
    id?: string
    priority?: number
}

interface AddManagedAccountResult {
    account: ManagedAccountRecord
    mirror: ConfigMirrorResult
    loginCommand: string
}

interface RemoveManagedAccountResult {
    removed: ManagedAccountRecord
    removedDir: string
    activeAccountId: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
}

function asNonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asFiniteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function hasMeaningfulJsonValue(value: unknown, depth: number = 0): boolean {
    if (depth > 6 || value === null || value === undefined) return false
    if (typeof value === 'string') return value.trim().length > 0
    if (typeof value === 'number') return Number.isFinite(value)
    if (typeof value === 'boolean') return value
    if (Array.isArray(value)) return value.some((item) => hasMeaningfulJsonValue(item, depth + 1))
    const rec = asRecord(value)
    if (!rec) return false
    return Object.values(rec).some((item) => hasMeaningfulJsonValue(item, depth + 1))
}

function hasNonEmptyJsonObjectFile(filePath: string): boolean {
    try {
        const stats = statSync(filePath)
        if (!stats.isFile() || stats.size === 0) return false
        const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')))
        return parsed !== null && hasMeaningfulJsonValue(parsed)
    } catch {
        return false
    }
}

function hasClaudeConfigAuthFile(filePath: string): boolean {
    try {
        const stats = statSync(filePath)
        if (!stats.isFile() || stats.size === 0) return false
        const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')))
        if (!parsed) return false
        if (asNonEmptyString(parsed.primaryApiKey)) return true
        const oauthAccount = asRecord(parsed.oauthAccount)
        if (!oauthAccount) return false
        return Boolean(
            asNonEmptyString(oauthAccount.emailAddress)
            || asNonEmptyString(oauthAccount.accountUuid)
            || asNonEmptyString(oauthAccount.organizationUuid)
        )
    } catch {
        return false
    }
}

function resolveBaseDir(options?: Pick<AccountPoolOptions, 'baseDir' | 'env'>): string {
    if (options?.baseDir) {
        return resolve(options.baseDir)
    }
    return join(resolveHapiHomeDir(options?.env ?? process.env), 'accounts')
}

function resolveHostHome(options?: Pick<AccountPoolOptions, 'hostHomeDir' | 'env'>): string {
    if (options?.hostHomeDir) {
        return resolve(options.hostHomeDir)
    }
    const envHome = asNonEmptyString(options?.env?.HOME)
    return envHome ? resolve(envHome) : homedir()
}

function resolveHostProviderDir(
    provider: AccountPoolProvider,
    options?: Pick<AccountPoolOptions, 'hostHomeDir' | 'env'>
): string {
    return join(resolveHostHome(options), provider === 'codex' ? '.codex' : '.claude')
}

function ensureDirSecure(dirPath: string): void {
    mkdirSync(dirPath, { recursive: true, mode: DIR_MODE })
    chmodSync(dirPath, DIR_MODE)
}

function writeFileAtomicSecure(filePath: string, content: string): void {
    ensureDirSecure(dirname(filePath))
    const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
    const tmpPath = `${filePath}.${suffix}.tmp`
    try {
        writeFileSync(tmpPath, content, { encoding: 'utf8', mode: FILE_MODE })
        chmodSync(tmpPath, FILE_MODE)
        renameSync(tmpPath, filePath)
    } catch (error) {
        try {
            rmSync(tmpPath, { force: true })
        } catch {
            // Best-effort cleanup of temp file
        }
        throw error
    }
}

function createEmptyProviderState(): ProviderPoolState {
    return {
        activeAccountId: SYSTEM_DEFAULT_ACCOUNT_ID,
        accounts: [],
        systemDefaultCooldownUntilMs: null,
        systemDefaultCooldownReason: null
    }
}

function createDefaultRegistry(): AccountPoolRegistry {
    return {
        version: 1,
        autoHotSwap: true,
        providers: {
            codex: createEmptyProviderState(),
            claude: createEmptyProviderState()
        }
    }
}

function validateAccountId(rawId: string): string {
    const trimmed = rawId.trim()
    if (!ACCOUNT_ID_RE.test(trimmed) || RESERVED_ACCOUNT_IDS.has(trimmed)) {
        throw new Error(
            `Invalid account id "${rawId}". Use 1-64 lowercase letters, digits, hyphens, or underscores, and do not use reserved names.`
        )
    }
    return trimmed
}

function deriveAccountId(label: string, existingIds: ReadonlySet<string>): string {
    const baseSlug = label
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48)
    const prefix = baseSlug && ACCOUNT_ID_RE.test(baseSlug) && !RESERVED_ACCOUNT_IDS.has(baseSlug)
        ? baseSlug
        : 'acct'
    if (!existingIds.has(prefix) && !RESERVED_ACCOUNT_IDS.has(prefix)) {
        return prefix
    }
    for (let index = 2; index < 10_000; index += 1) {
        const candidate = `${prefix.slice(0, 56)}-${index}`
        if (!existingIds.has(candidate) && !RESERVED_ACCOUNT_IDS.has(candidate)) {
            return candidate
        }
    }
    return `acct-${randomBytes(4).toString('hex')}`
}

function assertSafeManagedAccountDir(
    baseDir: string,
    provider: AccountPoolProvider,
    rawId: string,
    options?: Pick<AccountPoolOptions, 'hostHomeDir' | 'env'>
): string {
    const id = validateAccountId(rawId)
    const resolvedBase = resolve(baseDir)
    const providerDir = resolve(resolvedBase, provider)
    const targetDir = resolve(providerDir, id)
    if (relative(providerDir, targetDir) !== id) {
        throw new Error(`Unsafe managed account path for "${rawId}"`)
    }
    const hostHome = resolveHostHome(options)
    const forbidden = [
        hostHome,
        resolve(hostHome, '.codex'),
        resolve(hostHome, '.claude')
    ]
    if (forbidden.includes(targetDir)) {
        throw new Error(`Refusing to target host default directory for account "${id}"`)
    }
    if (existsSync(targetDir) && lstatSync(targetDir).isSymbolicLink()) {
        throw new Error(`Refusing to operate on symbolic link account directory "${targetDir}"`)
    }
    return targetDir
}

function parseAccountRecord(
    raw: unknown,
    provider: AccountPoolProvider,
    baseDir: string
): ManagedAccountRecord | null {
    const rec = asRecord(raw)
    if (!rec) return null
    const id = asNonEmptyString(rec.id)
    const label = asNonEmptyString(rec.label)
    if (!id || !label || !ACCOUNT_ID_RE.test(id) || RESERVED_ACCOUNT_IDS.has(id)) {
        return null
    }
    const expectedHome = resolve(baseDir, provider, id)
    const rawHome = asNonEmptyString(rec.homeDir)
    const homeDir = rawHome && resolve(rawHome) === expectedHome ? expectedHome : expectedHome
    const createdAt = asFiniteNumber(rec.createdAt) ?? 0
    const lastUsedAt = asFiniteNumber(rec.lastUsedAt)
    const cooldownUntilMs = asFiniteNumber(rec.cooldownUntilMs)
    const priority = asFiniteNumber(rec.priority) ?? DEFAULT_PRIORITY
    return {
        id,
        label,
        provider,
        homeDir,
        enabled: rec.enabled !== false,
        priority,
        createdAt,
        lastUsedAt,
        cooldownUntilMs,
        cooldownReason: asNonEmptyString(rec.cooldownReason)
    }
}

function parseProviderState(raw: unknown, provider: AccountPoolProvider, baseDir: string): ProviderPoolState {
    const rec = asRecord(raw)
    if (!rec) return createEmptyProviderState()
    const seen = new Set<string>()
    const accounts: ManagedAccountRecord[] = []
    if (Array.isArray(rec.accounts)) {
        for (const item of rec.accounts) {
            const parsed = parseAccountRecord(item, provider, baseDir)
            if (parsed && !seen.has(parsed.id)) {
                seen.add(parsed.id)
                accounts.push(parsed)
            }
        }
    }
    const rawActive = asNonEmptyString(rec.activeAccountId) ?? SYSTEM_DEFAULT_ACCOUNT_ID
    const activeAccountId = rawActive === SYSTEM_DEFAULT_ACCOUNT_ID || seen.has(rawActive)
        ? rawActive
        : SYSTEM_DEFAULT_ACCOUNT_ID
    return {
        activeAccountId,
        accounts,
        systemDefaultCooldownUntilMs: asFiniteNumber(rec.systemDefaultCooldownUntilMs),
        systemDefaultCooldownReason: asNonEmptyString(rec.systemDefaultCooldownReason)
    }
}

function readRegistry(baseDir: string): AccountPoolRegistry {
    const registryPath = join(baseDir, REGISTRY_FILE_NAME)
    if (!existsSync(registryPath)) {
        return createDefaultRegistry()
    }
    try {
        const parsed = asRecord(JSON.parse(readFileSync(registryPath, 'utf8')))
        if (!parsed) return createDefaultRegistry()
        const providers = asRecord(parsed.providers)
        return {
            version: 1,
            autoHotSwap: parsed.autoHotSwap !== false,
            providers: {
                codex: parseProviderState(providers?.codex, 'codex', baseDir),
                claude: parseProviderState(providers?.claude, 'claude', baseDir)
            }
        }
    } catch (error) {
        logger.debug('[accountPool] Failed to parse registry.json, falling back to default', error)
        return createDefaultRegistry()
    }
}

function writeRegistry(baseDir: string, registry: AccountPoolRegistry): void {
    const registryPath = join(baseDir, REGISTRY_FILE_NAME)
    writeFileAtomicSecure(registryPath, `${JSON.stringify(registry, null, 4)}\n`)
}

function isManagedAuthReady(provider: AccountPoolProvider, homeDir: string): boolean {
    if (provider === 'codex') {
        return hasNonEmptyJsonObjectFile(join(homeDir, 'auth.json'))
    }
    return (
        hasNonEmptyJsonObjectFile(join(homeDir, '.credentials.json'))
        || hasNonEmptyJsonObjectFile(join(homeDir, 'credentials.json'))
        || hasClaudeConfigAuthFile(join(homeDir, '.claude.json'))
    )
}

function isSystemDefaultAuthReady(
    provider: AccountPoolProvider,
    options?: Pick<AccountPoolOptions, 'hostHomeDir' | 'env'>
): boolean {
    const env = options?.env ?? process.env
    const hostDir = resolveHostProviderDir(provider, options)
    if (provider === 'codex') {
        return (
            hasNonEmptyJsonObjectFile(join(hostDir, 'auth.json'))
            || Boolean(asNonEmptyString(env.OPENAI_API_KEY))
        )
    }
    const hostHome = resolveHostHome(options)
    return (
        isManagedAuthReady('claude', hostDir)
        || hasClaudeConfigAuthFile(join(hostHome, '.claude.json'))
        || Boolean(
            asNonEmptyString(env.CLAUDE_CODE_OAUTH_TOKEN)
            || asNonEmptyString(env.ANTHROPIC_API_KEY)
            || asNonEmptyString(env.ANTHROPIC_AUTH_TOKEN)
        )
    )
}

function mirrorNonSecretConfig(
    provider: AccountPoolProvider,
    targetHomeDir: string,
    options?: Pick<AccountPoolOptions, 'hostHomeDir' | 'env' | 'warn'>
): ConfigMirrorResult {
    const configFile = provider === 'codex' ? 'config.toml' : 'settings.json'
    const sourcePath = join(resolveHostProviderDir(provider, options), configFile)
    const targetPath = join(targetHomeDir, configFile)
    const emitWarn = (warning: string): ConfigMirrorResult => {
        const preservedPrevious = existsSync(targetPath)
        if (options?.warn) {
            options.warn(warning)
        } else {
            logger.debug(`[accountPool] ${warning}`)
        }
        return { mirrored: false, preservedPrevious, sourcePath, targetPath, warning }
    }

    ensureDirSecure(targetHomeDir)
    let rawContent: string
    try {
        const stats = statSync(sourcePath)
        if (!stats.isFile()) {
            return emitWarn(`Host ${provider} config is not a regular file (${configFile}); keeping previous mirrored config.`)
        }
        rawContent = readFileSync(sourcePath, 'utf8')
    } catch {
        return emitWarn(`Host ${provider} config is missing or unreadable (${configFile}); keeping previous mirrored config.`)
    }

    if (rawContent.trim().length === 0) {
        return emitWarn(`Host ${provider} config is empty (${configFile}); refusing to overwrite mirrored config.`)
    }
    if (provider === 'claude') {
        try {
            if (!asRecord(JSON.parse(rawContent))) {
                return emitWarn(`Host claude settings.json is not a JSON object; keeping previous mirrored config.`)
            }
        } catch {
            return emitWarn(`Host claude settings.json is invalid JSON; keeping previous mirrored config.`)
        }
    }

    writeFileAtomicSecure(targetPath, rawContent)
    return { mirrored: true, preservedPrevious: false, sourcePath, targetPath, warning: null }
}

function buildAccountEnvPatch(
    provider: AccountPoolProvider,
    account: ManagedAccountRecord
): Record<string, string> {
    if (provider === 'codex') {
        return {
            CODEX_HOME: account.homeDir,
            [MANAGED_ACCOUNT_ID_ENV]: account.id
        }
    }
    return {
        CLAUDE_CONFIG_DIR: account.homeDir,
        [MANAGED_ACCOUNT_ID_ENV]: account.id
    }
}

function isCoolingDown(cooldownUntilMs: number | null, nowMs: number): boolean {
    return typeof cooldownUntilMs === 'number' && Number.isFinite(cooldownUntilMs) && cooldownUntilMs > nowMs
}

function findCoolingEarliestReset(
    providerState: ProviderPoolState,
    provider: AccountPoolProvider,
    nowMs: number,
    options?: Pick<AccountPoolOptions, 'hostHomeDir' | 'env'>
): number | null {
    const resets: number[] = []
    for (const account of providerState.accounts) {
        if (!account.enabled) continue
        if (isCoolingDown(account.cooldownUntilMs, nowMs)) {
            resets.push(account.cooldownUntilMs!)
        }
    }
    if (
        isCoolingDown(providerState.systemDefaultCooldownUntilMs, nowMs)
        && (providerState.activeAccountId === SYSTEM_DEFAULT_ACCOUNT_ID || isSystemDefaultAuthReady(provider, options))
    ) {
        resets.push(providerState.systemDefaultCooldownUntilMs!)
    }
    return resets.length > 0 ? Math.min(...resets) : null
}

function compareBackupCandidates(left: ManagedAccountRecord, right: ManagedAccountRecord): number {
    if (left.priority !== right.priority) return left.priority - right.priority
    const leftUsed = left.lastUsedAt ?? 0
    const rightUsed = right.lastUsedAt ?? 0
    if (leftUsed !== rightUsed) return leftUsed - rightUsed
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
    return left.id.localeCompare(right.id)
}

function findHealthyManagedCandidates(
    providerState: ProviderPoolState,
    provider: AccountPoolProvider,
    excludeIds: ReadonlySet<string>,
    nowMs: number
): ManagedAccountRecord[] {
    return providerState.accounts
        .filter((account) =>
            account.enabled
            && !excludeIds.has(account.id)
            && !isCoolingDown(account.cooldownUntilMs, nowMs)
            && isManagedAuthReady(provider, account.homeDir)
        )
        .sort(compareBackupCandidates)
}

function formatAccountLoginCommand(provider: AccountPoolProvider, homeDir: string): string {
    const quoted = JSON.stringify(homeDir)
    return provider === 'codex'
        ? `CODEX_HOME=${quoted} codex login`
        : `CLAUDE_CONFIG_DIR=${quoted} claude auth login`
}

export function addManagedAccount(input: AddManagedAccountInput): AddManagedAccountResult {
    const baseDir = resolveBaseDir(input)
    const label = input.label.trim()
    if (!label) {
        throw new Error('Account label is required.')
    }
    const registry = readRegistry(baseDir)
    const providerState = registry.providers[input.provider]
    const existingIds = new Set(providerState.accounts.map((account) => account.id))
    const id = input.id !== undefined ? validateAccountId(input.id) : deriveAccountId(label, existingIds)
    if (existingIds.has(id)) {
        throw new Error(`Managed ${input.provider} account "${id}" already exists.`)
    }
    const priority = input.priority !== undefined
        ? (Number.isFinite(input.priority) ? Math.trunc(input.priority) : DEFAULT_PRIORITY)
        : DEFAULT_PRIORITY
    const homeDir = assertSafeManagedAccountDir(baseDir, input.provider, id, input)
    ensureDirSecure(homeDir)
    const mirror = mirrorNonSecretConfig(input.provider, homeDir, input)
    const account: ManagedAccountRecord = {
        id,
        label,
        provider: input.provider,
        homeDir,
        enabled: true,
        priority,
        createdAt: input.nowMs ?? Date.now(),
        lastUsedAt: null,
        cooldownUntilMs: null,
        cooldownReason: null
    }
    providerState.accounts.push(account)
    writeRegistry(baseDir, registry)
    return {
        account,
        mirror,
        loginCommand: formatAccountLoginCommand(input.provider, homeDir)
    }
}

export function setActiveAccount(
    provider: AccountPoolProvider,
    rawAccountId: string,
    options?: AccountPoolOptions
): { activeAccountId: string; provider: AccountPoolProvider } {
    const baseDir = resolveBaseDir(options)
    const registry = readRegistry(baseDir)
    const providerState = registry.providers[provider]
    const trimmed = rawAccountId.trim()
    if (trimmed === 'default' || trimmed === SYSTEM_DEFAULT_ACCOUNT_ID) {
        providerState.activeAccountId = SYSTEM_DEFAULT_ACCOUNT_ID
        writeRegistry(baseDir, registry)
        return { activeAccountId: SYSTEM_DEFAULT_ACCOUNT_ID, provider }
    }
    const found = providerState.accounts.find((account) => account.id === trimmed)
    if (!found) {
        throw new Error(`Managed ${provider} account "${rawAccountId}" not found.`)
    }
    providerState.activeAccountId = found.id
    writeRegistry(baseDir, registry)
    return { activeAccountId: found.id, provider }
}

export function removeManagedAccount(
    provider: AccountPoolProvider,
    rawId: string,
    options?: AccountPoolOptions
): RemoveManagedAccountResult {
    const baseDir = resolveBaseDir(options)
    const id = validateAccountId(rawId)
    const targetDir = assertSafeManagedAccountDir(baseDir, provider, id, options)
    const registry = readRegistry(baseDir)
    const providerState = registry.providers[provider]
    const index = providerState.accounts.findIndex((account) => account.id === id)
    if (index === -1) {
        throw new Error(`Managed ${provider} account "${id}" not found.`)
    }
    const [removed] = providerState.accounts.splice(index, 1)
    if (providerState.activeAccountId === id) {
        providerState.activeAccountId = SYSTEM_DEFAULT_ACCOUNT_ID
    }
    writeRegistry(baseDir, registry)
    if (existsSync(targetDir)) {
        rmSync(targetDir, { recursive: true, force: true })
    }
    return {
        removed,
        removedDir: targetDir,
        activeAccountId: providerState.activeAccountId
    }
}

export function setAutoHotSwap(enabled: boolean, options?: AccountPoolOptions): { autoHotSwap: boolean } {
    const baseDir = resolveBaseDir(options)
    const registry = readRegistry(baseDir)
    registry.autoHotSwap = enabled
    writeRegistry(baseDir, registry)
    return { autoHotSwap: registry.autoHotSwap }
}

export function listProviderAccounts(
    options?: AccountPoolOptions & { provider?: AccountPoolProvider }
): { autoHotSwap: boolean; providers: ProviderAccountList[] } {
    const baseDir = resolveBaseDir(options)
    const nowMs = options?.nowMs ?? Date.now()
    const registry = readRegistry(baseDir)
    const targetProviders = options?.provider ? [options.provider] : PROVIDERS

    const providers = targetProviders.map((provider): ProviderAccountList => {
        const state = registry.providers[provider]
        const hostDir = resolveHostProviderDir(provider, options)
        const sysCooldown = isCoolingDown(state.systemDefaultCooldownUntilMs, nowMs)
            ? state.systemDefaultCooldownUntilMs
            : null
        const entries: AccountListEntry[] = [
            {
                id: SYSTEM_DEFAULT_ACCOUNT_ID,
                label: 'Host default login',
                provider,
                isSystemDefault: true,
                active: state.activeAccountId === SYSTEM_DEFAULT_ACCOUNT_ID,
                enabled: true,
                priority: null,
                homeDir: hostDir,
                authReady: isSystemDefaultAuthReady(provider, options),
                cooldownUntilMs: sysCooldown,
                cooldownRemainingMs: sysCooldown ? Math.max(0, sysCooldown - nowMs) : 0,
                cooldownReason: sysCooldown ? state.systemDefaultCooldownReason : null,
                createdAt: null,
                lastUsedAt: null
            },
            ...state.accounts.map((account): AccountListEntry => {
                const activeCooldown = isCoolingDown(account.cooldownUntilMs, nowMs)
                    ? account.cooldownUntilMs
                    : null
                return {
                    id: account.id,
                    label: account.label,
                    provider,
                    isSystemDefault: false,
                    active: state.activeAccountId === account.id,
                    enabled: account.enabled,
                    priority: account.priority,
                    homeDir: account.homeDir,
                    authReady: isManagedAuthReady(provider, account.homeDir),
                    cooldownUntilMs: activeCooldown,
                    cooldownRemainingMs: activeCooldown ? Math.max(0, activeCooldown - nowMs) : 0,
                    cooldownReason: activeCooldown ? account.cooldownReason : null,
                    createdAt: account.createdAt,
                    lastUsedAt: account.lastUsedAt
                }
            })
        ]
        return {
            provider,
            activeAccountId: state.activeAccountId,
            accounts: entries
        }
    })

    return { autoHotSwap: registry.autoHotSwap, providers }
}

export function getAccountPoolStatus(options?: AccountPoolOptions): AccountPoolStatusSummary {
    const baseDir = resolveBaseDir(options)
    const nowMs = options?.nowMs ?? Date.now()
    const registry = readRegistry(baseDir)

    const buildSummary = (provider: AccountPoolProvider): ProviderPoolStatusSummary => {
        const state = registry.providers[provider]
        const enabledAccounts = state.accounts.filter((account) => account.enabled)
        const healthyManaged = enabledAccounts.filter(
            (account) => !isCoolingDown(account.cooldownUntilMs, nowMs) && isManagedAuthReady(provider, account.homeDir)
        )
        const coolingManaged = enabledAccounts.filter((account) => isCoolingDown(account.cooldownUntilMs, nowMs))
        const systemDefaultAuthReady = isSystemDefaultAuthReady(provider, options)
        const systemDefaultCoolingDown = isCoolingDown(state.systemDefaultCooldownUntilMs, nowMs)
        const healthyBackups = healthyManaged.filter((account) => account.id !== state.activeAccountId).length
            + (state.activeAccountId !== SYSTEM_DEFAULT_ACCOUNT_ID && systemDefaultAuthReady && !systemDefaultCoolingDown ? 1 : 0)
        return {
            provider,
            activeAccountId: state.activeAccountId,
            totalManaged: state.accounts.length,
            enabledManaged: enabledAccounts.length,
            healthyManaged: healthyManaged.length,
            coolingDownCount: coolingManaged.length + (systemDefaultCoolingDown ? 1 : 0),
            systemDefaultAuthReady,
            systemDefaultCoolingDown,
            earliestResetAtMs: findCoolingEarliestReset(state, provider, nowMs, options),
            hotSwapReady: registry.autoHotSwap && healthyBackups > 0
        }
    }

    return {
        autoHotSwap: registry.autoHotSwap,
        providers: {
            codex: buildSummary('codex'),
            claude: buildSummary('claude')
        }
    }
}

export function recordAccountCooldown(
    provider: AccountPoolProvider,
    accountIdOrHome: string | null | undefined,
    resetsAtMs: number,
    reason?: string | null,
    options?: AccountPoolOptions
): RecordCooldownResult {
    const nowMs = options?.nowMs ?? Date.now()
    if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) {
        return { recorded: false, accountId: null, cooldownUntilMs: null }
    }
    const env = options?.env ?? process.env
    if (!options?.baseDir && env.VITEST === 'true' && !env.DUGONG_HOME) {
        return { recorded: false, accountId: null, cooldownUntilMs: null }
    }
    const baseDir = resolveBaseDir(options)
    const registryPath = join(baseDir, REGISTRY_FILE_NAME)
    if (!options?.baseDir && !existsSync(registryPath)) {
        return { recorded: false, accountId: null, cooldownUntilMs: null }
    }

    const registry = readRegistry(baseDir)
    const state = registry.providers[provider]
    const trimmedRef = asNonEmptyString(accountIdOrHome)
    const hostProviderDir = resolve(resolveHostProviderDir(provider, options))
    const normalizedReason = asNonEmptyString(reason) ?? 'usage_limit'
    const normalizedReset = Math.trunc(resetsAtMs)

    const isSystemDefaultTarget = !trimmedRef
        || trimmedRef === SYSTEM_DEFAULT_ACCOUNT_ID
        || trimmedRef === 'default'
        || resolve(trimmedRef) === hostProviderDir

    if (isSystemDefaultTarget) {
        const nextUntil = isCoolingDown(state.systemDefaultCooldownUntilMs, nowMs)
            ? Math.max(state.systemDefaultCooldownUntilMs!, normalizedReset)
            : normalizedReset
        state.systemDefaultCooldownUntilMs = nextUntil
        state.systemDefaultCooldownReason = normalizedReason
        writeRegistry(baseDir, registry)
        return { recorded: true, accountId: SYSTEM_DEFAULT_ACCOUNT_ID, cooldownUntilMs: nextUntil }
    }

    const resolvedRef = resolve(trimmedRef)
    const matched = state.accounts.find(
        (account) => account.id === trimmedRef || resolve(account.homeDir) === resolvedRef
    )
    if (!matched) {
        return { recorded: false, accountId: null, cooldownUntilMs: null }
    }
    const nextUntil = isCoolingDown(matched.cooldownUntilMs, nowMs)
        ? Math.max(matched.cooldownUntilMs!, normalizedReset)
        : normalizedReset
    matched.cooldownUntilMs = nextUntil
    matched.cooldownReason = normalizedReason
    writeRegistry(baseDir, registry)
    return { recorded: true, accountId: matched.id, cooldownUntilMs: nextUntil }
}

function trySelectDirectAccount(
    providerState: ProviderPoolState,
    provider: AccountPoolProvider,
    primaryId: string,
    excludeSet: ReadonlySet<string>,
    nowMs: number,
    autoHotSwap: boolean
): AccountLaunchSelection | null {
    if (excludeSet.has(primaryId)) return null
    if (primaryId === SYSTEM_DEFAULT_ACCOUNT_ID) {
        if (isCoolingDown(providerState.systemDefaultCooldownUntilMs, nowMs)) return null
        return {
            provider,
            accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
            homeDir: null,
            envPatch: {},
            hotSwappedFrom: null,
            autoHotSwap,
            allCoolingDown: false,
            earliestResetAtMs: null,
            cooldownUntilMs: null,
            reason: 'preferred_healthy'
        }
    }
    const record = providerState.accounts.find((account) => account.id === primaryId)
    if (!record || !record.enabled || isCoolingDown(record.cooldownUntilMs, nowMs)) {
        return null
    }
    if (!isManagedAuthReady(provider, record.homeDir)) {
        return null
    }
    return {
        provider,
        accountId: record.id,
        homeDir: record.homeDir,
        envPatch: buildAccountEnvPatch(provider, record),
        hotSwappedFrom: null,
        autoHotSwap,
        allCoolingDown: false,
        earliestResetAtMs: null,
        cooldownUntilMs: null,
        reason: 'preferred_healthy'
    }
}

function buildDisabledHotSwapResult(
    state: ProviderPoolState,
    options: SelectAccountOptions,
    primaryId: string,
    excludeSet: ReadonlySet<string>,
    earliestResetAtMs: number | null,
    nowMs: number
): AccountLaunchSelection {
    if (options.requireHotSwap || excludeSet.has(primaryId)) {
        return {
            provider: options.provider,
            accountId: null,
            homeDir: null,
            envPatch: {},
            hotSwappedFrom: null,
            autoHotSwap: false,
            allCoolingDown: earliestResetAtMs !== null,
            earliestResetAtMs,
            cooldownUntilMs: earliestResetAtMs,
            reason: 'auto_hotswap_disabled'
        }
    }
    if (primaryId === SYSTEM_DEFAULT_ACCOUNT_ID) {
        const cooldown = isCoolingDown(state.systemDefaultCooldownUntilMs, nowMs)
            ? state.systemDefaultCooldownUntilMs
            : null
        return {
            provider: options.provider,
            accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
            homeDir: null,
            envPatch: {},
            hotSwappedFrom: null,
            autoHotSwap: false,
            allCoolingDown: earliestResetAtMs !== null,
            earliestResetAtMs,
            cooldownUntilMs: cooldown,
            reason: 'auto_hotswap_disabled'
        }
    }
    const primaryRecord = state.accounts.find((account) => account.id === primaryId && account.enabled)
    if (!primaryRecord) {
        return {
            provider: options.provider,
            accountId: null,
            homeDir: null,
            envPatch: {},
            hotSwappedFrom: null,
            autoHotSwap: false,
            allCoolingDown: earliestResetAtMs !== null,
            earliestResetAtMs,
            cooldownUntilMs: earliestResetAtMs,
            reason: 'auto_hotswap_disabled'
        }
    }
    const cooldown = isCoolingDown(primaryRecord.cooldownUntilMs, nowMs)
        ? primaryRecord.cooldownUntilMs
        : null
    return {
        provider: options.provider,
        accountId: primaryRecord.id,
        homeDir: primaryRecord.homeDir,
        envPatch: buildAccountEnvPatch(options.provider, primaryRecord),
        hotSwappedFrom: null,
        autoHotSwap: false,
        allCoolingDown: earliestResetAtMs !== null,
        earliestResetAtMs,
        cooldownUntilMs: cooldown,
        reason: 'auto_hotswap_disabled'
    }
}

export function selectHealthyAccountForLaunch(options: SelectAccountOptions): AccountLaunchSelection {
    const baseDir = resolveBaseDir(options)
    const nowMs = options.nowMs ?? Date.now()
    const registry = readRegistry(baseDir)
    const state = registry.providers[options.provider]
    const excludeSet = new Set(
        (options.excludeAccountIds ?? []).map((item) => (item === 'default' ? SYSTEM_DEFAULT_ACCOUNT_ID : item))
    )

    if (state.accounts.length === 0) {
        const sysCooldown = isCoolingDown(state.systemDefaultCooldownUntilMs, nowMs)
            ? state.systemDefaultCooldownUntilMs
            : null
        if (options.requireHotSwap || excludeSet.has(SYSTEM_DEFAULT_ACCOUNT_ID)) {
            return {
                provider: options.provider,
                accountId: null,
                homeDir: null,
                envPatch: {},
                hotSwappedFrom: null,
                autoHotSwap: registry.autoHotSwap,
                allCoolingDown: sysCooldown !== null,
                earliestResetAtMs: sysCooldown,
                cooldownUntilMs: sysCooldown,
                reason: 'no_alternate_available'
            }
        }
        return {
            provider: options.provider,
            accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
            homeDir: null,
            envPatch: {},
            hotSwappedFrom: null,
            autoHotSwap: registry.autoHotSwap,
            allCoolingDown: false,
            earliestResetAtMs: null,
            cooldownUntilMs: null,
            reason: 'no_managed_accounts'
        }
    }

    const rawPreferred = asNonEmptyString(options.preferredAccountId)
    const primaryId = rawPreferred
        ? (rawPreferred === 'default' ? SYSTEM_DEFAULT_ACCOUNT_ID : rawPreferred)
        : state.activeAccountId

    if (!options.requireHotSwap || rawPreferred) {
        const direct = trySelectDirectAccount(state, options.provider, primaryId, excludeSet, nowMs, registry.autoHotSwap)
        if (direct) {
            const swappedFrom = options.requireHotSwap
                ? (options.excludeAccountIds?.[0] ?? (state.activeAccountId !== direct.accountId ? state.activeAccountId : null))
                : null
            return swappedFrom
                ? { ...direct, hotSwappedFrom: swappedFrom, reason: 'hot_swapped' }
                : direct
        }
    }

    const earliestResetAtMs = findCoolingEarliestReset(state, options.provider, nowMs, options)
    if (!registry.autoHotSwap) {
        return buildDisabledHotSwapResult(state, options, primaryId, excludeSet, earliestResetAtMs, nowMs)
    }

    const swapSource = options.excludeAccountIds?.[0] ?? primaryId
    const managedCandidates = findHealthyManagedCandidates(state, options.provider, excludeSet, nowMs)
    if (managedCandidates.length > 0) {
        const chosen = managedCandidates[0]
        return {
            provider: options.provider,
            accountId: chosen.id,
            homeDir: chosen.homeDir,
            envPatch: buildAccountEnvPatch(options.provider, chosen),
            hotSwappedFrom: swapSource !== chosen.id ? swapSource : null,
            autoHotSwap: true,
            allCoolingDown: false,
            earliestResetAtMs: null,
            cooldownUntilMs: null,
            reason: 'hot_swapped'
        }
    }

    if (
        !excludeSet.has(SYSTEM_DEFAULT_ACCOUNT_ID)
        && !isCoolingDown(state.systemDefaultCooldownUntilMs, nowMs)
        && isSystemDefaultAuthReady(options.provider, options)
    ) {
        return {
            provider: options.provider,
            accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
            homeDir: null,
            envPatch: {},
            hotSwappedFrom: swapSource !== SYSTEM_DEFAULT_ACCOUNT_ID ? swapSource : null,
            autoHotSwap: true,
            allCoolingDown: false,
            earliestResetAtMs: null,
            cooldownUntilMs: null,
            reason: 'hot_swapped'
        }
    }

    return {
        provider: options.provider,
        accountId: null,
        homeDir: null,
        envPatch: {},
        hotSwappedFrom: null,
        autoHotSwap: true,
        allCoolingDown: earliestResetAtMs !== null,
        earliestResetAtMs,
        cooldownUntilMs: earliestResetAtMs,
        reason: earliestResetAtMs !== null ? 'all_cooling_down' : 'no_alternate_available'
    }
}

function findTranscriptFileInTree(rootDir: string, matcher: (filename: string) => boolean): string | null {
    if (!existsSync(rootDir)) return null
    const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
    while (stack.length > 0) {
        const current = stack.pop()!
        if (current.depth > 5) continue
        let entries
        try {
            entries = readdirSync(current.dir, { withFileTypes: true })
        } catch {
            continue
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue
            const fullPath = join(current.dir, entry.name)
            if (entry.isDirectory()) {
                stack.push({ dir: fullPath, depth: current.depth + 1 })
            } else if (entry.isFile() && matcher(entry.name)) {
                return fullPath
            }
        }
    }
    return null
}

function mirrorSingleSessionTranscript(input: {
    provider: AccountPoolProvider
    sourceHomeDir: string
    targetHomeDir: string
    resumeSessionId: string
}): boolean {
    if (!TRANSCRIPT_ID_RE.test(input.resumeSessionId)) return false
    const subDir = input.provider === 'codex' ? 'sessions' : 'projects'
    const sourceRoot = join(input.sourceHomeDir, subDir)
    const matcher = input.provider === 'codex'
        ? (name: string) => name.endsWith(`-${input.resumeSessionId}.jsonl`) || name === `${input.resumeSessionId}.jsonl`
        : (name: string) => name === `${input.resumeSessionId}.jsonl`
    const sourceFile = findTranscriptFileInTree(sourceRoot, matcher)
    if (!sourceFile) return false
    const relPath = relative(sourceRoot, sourceFile)
    if (!relPath || relPath.startsWith('..')) return false
    const targetFile = join(input.targetHomeDir, subDir, relPath)
    if (existsSync(targetFile)) return false
    try {
        ensureDirSecure(dirname(targetFile))
        copyFileSync(sourceFile, targetFile)
        chmodSync(targetFile, FILE_MODE)
        return true
    } catch {
        return false
    }
}

export function prepareManagedAccountForLaunch(
    input: AccountPoolOptions & {
        provider: AccountPoolProvider
        accountId: string
        sourceAccountId?: string | null
        resumeSessionId?: string | null
    }
): { mirror: ConfigMirrorResult | null; transcriptMirrored: boolean } {
    if (input.accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
        return { mirror: null, transcriptMirrored: false }
    }
    const baseDir = resolveBaseDir(input)
    const registry = readRegistry(baseDir)
    const state = registry.providers[input.provider]
    const account = state.accounts.find((item) => item.id === input.accountId)
    if (!account) {
        return { mirror: null, transcriptMirrored: false }
    }

    const safeHomeDir = assertSafeManagedAccountDir(baseDir, input.provider, account.id, input)
    const mirror = mirrorNonSecretConfig(input.provider, safeHomeDir, input)

    let transcriptMirrored = false
    const resumeId = asNonEmptyString(input.resumeSessionId)
    const sourceId = asNonEmptyString(input.sourceAccountId)
    if (resumeId && sourceId && sourceId !== account.id) {
        const sourceHomeDir = sourceId === SYSTEM_DEFAULT_ACCOUNT_ID
            ? resolveHostProviderDir(input.provider, input)
            : state.accounts.find((item) => item.id === sourceId)?.homeDir ?? null
        if (sourceHomeDir && resolve(sourceHomeDir) !== resolve(safeHomeDir)) {
            transcriptMirrored = mirrorSingleSessionTranscript({
                provider: input.provider,
                sourceHomeDir,
                targetHomeDir: safeHomeDir,
                resumeSessionId: resumeId
            })
        }
    }

    account.lastUsedAt = input.nowMs ?? Date.now()
    writeRegistry(baseDir, registry)
    return { mirror, transcriptMirrored }
}
