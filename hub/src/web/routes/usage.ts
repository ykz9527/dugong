import { Hono } from 'hono'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import type {
    AgentQuotaAccount,
    UsageMachineQuotasEntry,
    UsageQuotasResponse,
    UsageSummaryResponse
} from '@hapi/protocol/apiTypes'
import type { WebAppEnv } from '../middleware/auth'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import { getUsageSummary } from '../../sync/usageService'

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
    onQuotaAlert?: (accountKey: string, title: string, detail: string) => void
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const quotaMemory = createQuotaMemory()

    app.get('/usage/summary', (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Usage summary is only available to the hub owner' }, 403)
        }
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
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Usage quotas are only available to the hub owner' }, 403)
        }
        const engine = getSyncEngine?.() ?? null
        const updatedAt = Date.now()
        if (!engine) {
            const emptyResponse: UsageQuotasResponse = { machines: [], updatedAt }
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
                    if (onQuotaAlert) {
                        for (const account of accounts) {
                            if (account.status === 'unauthenticated') {
                                onQuotaAlert(
                                    `${machine.id}:${account.agent}:auth`,
                                    `${machineName} · ${account.agent} 登录失效`,
                                    account.note?.trim() || '智能体账号需要重新登录'
                                )
                            } else if (account.spendControlReached) {
                                onQuotaAlert(
                                    `${machine.id}:${account.agent}:spend`,
                                    `${machineName} · ${account.agent} 达到消费上限`,
                                    account.note?.trim() || '已触发账号消费上限保护'
                                )
                            } else if (account.status === 'ok') {
                                const lowBucket = account.buckets.find((b) => b.remainingPercent <= 5)
                                if (lowBucket) {
                                    onQuotaAlert(
                                        `${machine.id}:${account.agent}:${lowBucket.id}`,
                                        `${machineName} · ${account.agent} 配额不足`,
                                        `${lowBucket.label} 剩余 ${Math.round(lowBucket.remainingPercent)}%`
                                    )
                                }
                            }
                        }
                    }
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

        const response: UsageQuotasResponse = {
            machines,
            updatedAt: Date.now()
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    return app
}
