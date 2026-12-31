import { Hono } from 'hono'
import { MACHINE_CAPABILITIES, type SyncEvent } from '@hapi/protocol'
import {
    UpdateUsageMutedSignInsRequestSchema,
    type AgentQuotaAccount,
    type UsageMachineQuotasEntry,
    type UsageMutedSignInsResponse,
    type UsageQuotasResponse,
    type UsageSummaryResponse
} from '@hapi/protocol/apiTypes'
import {
    normalizeMutedSignIns,
    readMutedSignIns,
    updateMutedSignIns
} from '../../config/mutedSignIns'
import { GIT_HOST_OWNER_NAMESPACE } from '../../gitHost'
import type { WebAppEnv } from '../middleware/auth'
import { requireAdmin } from '../middleware/authz'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import { getUsageSummary } from '../../sync/usageService'

export type UsageRoutesOptions = {
    dataDir?: string
    publish?: (event: SyncEvent) => void
    onAccountRecovered?: (signInKey: string) => void
    onSignInsMuted?: (signInKeys: string[]) => void
    onQuotasPolled?: (machineId: string, accounts: readonly AgentQuotaAccount[]) => void
}

/**
 * Remembers each account's last good reading and attaches it to a failed one:
 * a quota is read by starting the agent's CLI, which fails whenever its
 * provider is down. In memory only; a hub restart starts over.
 */
function createQuotaMemory() {
    const byMachine = new Map<string, Map<string, AgentQuotaAccount>>()

    const attach = (account: AgentQuotaAccount, good: AgentQuotaAccount | undefined): AgentQuotaAccount => {
        if (!good || account.buckets.length > 0) return account
        // A window that has reset since says nothing about now.
        const buckets = good.buckets.filter((bucket) => !bucket.resetsAt || bucket.resetsAt > Date.now())
        return buckets.length > 0 ? { ...account, lastKnown: { buckets, updatedAt: good.updatedAt } } : account
    }

    return {
        merge(machineId: string, accounts: AgentQuotaAccount[]): AgentQuotaAccount[] {
            const known = byMachine.get(machineId) ?? new Map<string, AgentQuotaAccount>()
            byMachine.set(machineId, known)
            return accounts.map((account) => {
                if (account.status === 'error') return attach(account, known.get(account.agent))
                if (account.status === 'ok' && account.buckets.length > 0) known.set(account.agent, account)
                else known.delete(account.agent)
                return account
            })
        },
        /** The whole machine did not answer. */
        unreachable(machineId: string, note: string): AgentQuotaAccount[] {
            return [...(byMachine.get(machineId)?.values() ?? [])].map((good) => attach({
                agent: good.agent, available: true, status: 'error', buckets: [], note, updatedAt: Date.now()
            }, good))
        }
    }
}

export function createUsageRoutes(
    store: Store,
    getSyncEngine?: () => SyncEngine | null,
    onQuotaAlert?: (accountKey: string, title: string, detail: string, signInKey?: string) => void,
    options?: UsageRoutesOptions
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const quotaMemory = createQuotaMemory()
    const fallbackMutedSignIns = new Set<string>()

    const getMutedSignIns = async (): Promise<string[]> => {
        if (options?.dataDir) {
            return await readMutedSignIns(options.dataDir)
        }
        return normalizeMutedSignIns([...fallbackMutedSignIns])
    }

    const mutateMutedSignIns = async (
        keys: readonly string[],
        muted: boolean
    ): Promise<{ mutedSignIns: string[]; changed: boolean }> => {
        if (options?.dataDir) {
            return await updateMutedSignIns(options.dataDir, keys, muted)
        }
        const normalized = normalizeMutedSignIns(keys)
        const before = normalizeMutedSignIns([...fallbackMutedSignIns])
        for (const key of normalized) {
            if (muted) fallbackMutedSignIns.add(key)
            else fallbackMutedSignIns.delete(key)
        }
        const after = normalizeMutedSignIns([...fallbackMutedSignIns])
        const changed = before.length !== after.length || before.some((item, idx) => item !== after[idx])
        return { mutedSignIns: after, changed }
    }

    const broadcastMutedSignIns = (callerNamespace: string, mutedSignIns: string[]): void => {
        if (!options?.publish) return
        options.publish({
            type: 'usage-muted-sign-ins-updated',
            namespace: callerNamespace,
            mutedSignIns
        })
        if (callerNamespace !== GIT_HOST_OWNER_NAMESPACE) {
            options.publish({
                type: 'usage-muted-sign-ins-updated',
                namespace: GIT_HOST_OWNER_NAMESPACE,
                mutedSignIns
            })
        }
    }

    app.get('/usage/summary', (c) => {
        const denied = requireAdmin(c, 'Usage summary is only available to the hub owner')
        if (denied) return denied
        const range = c.req.query('range')
        const timeZone = c.req.query('timeZone') ?? 'UTC'
        if (timeZone.length > 100) {
            return c.json({ error: 'Invalid timeZone' }, 400)
        }
        try {
            new Intl.DateTimeFormat('en-US', { timeZone })
        } catch {
            return c.json({ error: 'Invalid timeZone' }, 400)
        }
        const response: UsageSummaryResponse = getUsageSummary(store, c.get('namespace'), range, timeZone)
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.get('/usage/quotas', async (c) => {
        const denied = requireAdmin(c, 'Usage quotas are only available to the hub owner')
        if (denied) return denied
        const engine = getSyncEngine?.() ?? null
        const updatedAt = Date.now()
        if (!engine) {
            const mutedSignIns = await getMutedSignIns()
            const emptyResponse: UsageQuotasResponse = { machines: [], mutedSignIns, updatedAt }
            c.header('Cache-Control', 'no-store')
            return c.json(emptyResponse)
        }

        const refreshQuery = c.req.query('refresh')
        const refresh = refreshQuery === '1' || refreshQuery === 'true'
        const onlineMachines = engine.getOnlineMachinesByNamespace('default')

        const machines: UsageMachineQuotasEntry[] = await Promise.all(
            onlineMachines.map(async (machine): Promise<UsageMachineQuotasEntry> => {
                const machineName = machine.metadata?.displayName?.trim()
                    || machine.metadata?.host?.trim()
                    || machine.id
                const supported = Boolean(machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentQuotas))
                if (!supported) {
                    return {
                        machineId: machine.id,
                        machineName,
                        supported: false,
                        accounts: [],
                        fetchedAt: null
                    }
                }
                try {
                    const result = await engine.getAgentQuotas(machine.id, { refresh })
                    const accounts = quotaMemory.merge(machine.id, result.accounts)
                    return {
                        machineId: machine.id,
                        machineName,
                        supported: true,
                        accounts,
                        fetchedAt: result.fetchedAt
                    }
                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Failed to fetch quotas'
                    return {
                        machineId: machine.id,
                        machineName,
                        supported: true,
                        accounts: quotaMemory.unreachable(machine.id, message),
                        fetchedAt: null,
                        error: message
                    }
                }
            })
        )

        let mutedSignIns = await getMutedSignIns()
        const mutedBeforeRecovery = new Set(mutedSignIns)
        const healthySignInKeys: string[] = []
        for (const machine of machines) {
            if (!machine.supported || machine.error) continue
            options?.onQuotasPolled?.(machine.machineId, machine.accounts)
            for (const account of machine.accounts) {
                if (account.status !== 'ok') continue
                const key = `${machine.machineId}:${account.agent}`
                options?.onAccountRecovered?.(key)
                const hasLowBucket = account.buckets.some((bucket) => bucket.remainingPercent <= 5)
                if (!account.spendControlReached && !hasLowBucket) {
                    healthySignInKeys.push(key)
                }
            }
        }

        const keysToAutoUnmute = healthySignInKeys.filter((key) => mutedBeforeRecovery.has(key))
        if (keysToAutoUnmute.length > 0) {
            const updated = await mutateMutedSignIns(keysToAutoUnmute, false)
            mutedSignIns = updated.mutedSignIns
            if (updated.changed) {
                broadcastMutedSignIns(c.get('namespace'), mutedSignIns)
            }
        }

        if (onQuotaAlert) {
            for (const machine of machines) {
                if (!machine.supported || machine.error) continue
                for (const account of machine.accounts) {
                    const signInKey = `${machine.machineId}:${account.agent}`
                    if (mutedBeforeRecovery.has(signInKey)) continue
                    if (account.status === 'unauthenticated') {
                        onQuotaAlert(
                            `${signInKey}:auth`,
                            `${machine.machineName} · ${account.agent} 登录失效`,
                            account.note?.trim() || '智能体账号需要重新登录',
                            signInKey
                        )
                    } else if (account.spendControlReached) {
                        onQuotaAlert(
                            `${signInKey}:spend`,
                            `${machine.machineName} · ${account.agent} 达到消费上限`,
                            account.note?.trim() || '已触发账号消费上限保护',
                            signInKey
                        )
                    } else if (account.status === 'ok') {
                        const lowBucket = account.buckets.find((b) => b.remainingPercent <= 5)
                        if (lowBucket) {
                            onQuotaAlert(
                                `${signInKey}:${lowBucket.id}`,
                                `${machine.machineName} · ${account.agent} 配额不足`,
                                `${lowBucket.label} 剩余 ${Math.round(lowBucket.remainingPercent)}%`,
                                signInKey
                            )
                        }
                    }
                }
            }
        }

        const response: UsageQuotasResponse = {
            machines,
            mutedSignIns,
            updatedAt: Date.now()
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    app.put('/usage/muted-sign-ins', async (c) => {
        const denied = requireAdmin(c, 'Usage quotas are only available to the hub owner')
        if (denied) return denied
        const json = await c.req.json().catch(() => null)
        const parsed = UpdateUsageMutedSignInsRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        const { mutedSignIns, changed } = await mutateMutedSignIns(parsed.data.keys, parsed.data.muted)
        if (parsed.data.muted) {
            options?.onSignInsMuted?.(parsed.data.keys)
        }
        if (changed) {
            broadcastMutedSignIns(c.get('namespace'), mutedSignIns)
        }
        const response: UsageMutedSignInsResponse = { mutedSignIns }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    return app
}
