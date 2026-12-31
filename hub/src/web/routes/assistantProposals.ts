import {
    AssistantProposalStatusSchema,
    RejectAssistantProposalRequestSchema,
    type ApproveAssistantProposalResponse,
    type AssistantProposal,
    type AssistantProposalListResponse,
    type RejectAssistantProposalResponse
} from '@hapi/protocol'
import { Hono, type Context } from 'hono'
import type { Store, StoredAssistantProposal } from '../../store'
import type { ProactiveAssistantService } from '../../sync/proactiveAssistant'
import type { SyncEvent } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { getAuthUser, resolveCallerWorkspaceUserId } from '../middleware/authz'

function toAssistantProposal(row: StoredAssistantProposal): AssistantProposal {
    return { ...row }
}

/**
 * Proactive assistant pre-execution proposals (member-isolated REST API).
 *
 * - `GET /api/assistant/proposals`: list proposals for the caller's workspace user
 *   (admins may pass `?workspaceUser=<id>`, non-admin members are strictly locked
 *   to their own `workspaceUserId`).
 * - `POST /api/assistant/proposals/:id/approve`: atomically claim & execute the
 *   typed proposal action (concurrent double-clicks return 409).
 * - `POST /api/assistant/proposals/:id/reject`: reject with optional note to
 *   suppress duplicate proposals within the cooldown window.
 */
export function createAssistantProposalsRoutes(options: {
    store: Store
    publish: (event: SyncEvent) => void
    getProactiveAssistant: () => ProactiveAssistantService | null
}): Hono<WebAppEnv> {
    const { store, publish, getProactiveAssistant } = options
    const app = new Hono<WebAppEnv>()

    const requireWorkspaceUser = (c: Context<WebAppEnv>, id: string | undefined) => {
        const resolved = resolveCallerWorkspaceUserId(c, id, { strict: true })
        if (resolved instanceof Response) return resolved
        if (!resolved) return null
        return store.workspaceUsers.get(resolved, c.get('namespace'))
    }

    const assertOwnedWorkspaceUser = (c: Context<WebAppEnv>, workspaceUserId: string): Response | null => {
        const authUser = getAuthUser(c)
        if (authUser && authUser.role !== 'admin' && authUser.workspaceUserId !== workspaceUserId) {
            return c.json({ error: 'Access denied' }, 403)
        }
        return null
    }

    /** Route-level concurrent approval guard in case service is shared or racing. */
    const approving = new Set<string>()

    app.get('/assistant/proposals', (c) => {
        const user = requireWorkspaceUser(c, c.req.query('workspaceUser'))
        if (user instanceof Response) return user
        if (!user) {
            return c.json({ error: 'Workspace user not found' }, 404)
        }

        const rawStatus = c.req.query('status')?.trim()
        let status: AssistantProposal['status'] | 'all' | undefined
        if (rawStatus && rawStatus !== 'all') {
            const parsedStatus = AssistantProposalStatusSchema.safeParse(rawStatus)
            if (!parsedStatus.success) {
                return c.json({ error: 'Invalid status filter' }, 400)
            }
            status = parsedStatus.data
        } else if (rawStatus === 'all') {
            status = 'all'
        }

        const rawLimit = c.req.query('limit')
        let limit: number | undefined
        if (rawLimit !== undefined) {
            const parsed = Number(rawLimit)
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
                return c.json({ error: 'limit must be an integer between 1 and 200' }, 400)
            }
            limit = parsed
        }

        const proposals = store.assistantProposals.listByUser(c.get('namespace'), user.id, {
            status,
            limit
        })
        const response: AssistantProposalListResponse = {
            proposals: proposals.map(toAssistantProposal)
        }
        return c.json(response)
    })

    app.post('/assistant/proposals/:id/approve', async (c) => {
        const namespace = c.get('namespace')
        const id = c.req.param('id') ?? ''
        const current = store.assistantProposals.get(id, namespace)
        if (!current) {
            return c.json({ error: 'Proposal not found' }, 404)
        }
        const denied = assertOwnedWorkspaceUser(c, current.workspaceUserId)
        if (denied) return denied

        if (approving.has(id)) {
            return c.json({ error: 'Proposal is already executing', proposal: toAssistantProposal(current) }, 409)
        }

        const service = getProactiveAssistant()
        if (!service) {
            return c.json({ error: 'Hub is still starting up' }, 503)
        }

        approving.add(id)
        try {
            const outcome = await service.approveProposal(namespace, id, current.workspaceUserId)
            if (!outcome.ok) {
                return c.json(
                    outcome.proposal
                        ? { error: outcome.error, proposal: toAssistantProposal(outcome.proposal) }
                        : { error: outcome.error },
                    outcome.status
                )
            }
            const response: ApproveAssistantProposalResponse = {
                proposal: toAssistantProposal(outcome.proposal),
                result: outcome.result
            }
            return c.json(response)
        } finally {
            approving.delete(id)
        }
    })

    app.post('/assistant/proposals/:id/reject', async (c) => {
        const namespace = c.get('namespace')
        const id = c.req.param('id') ?? ''
        const parsed = RejectAssistantProposalRequestSchema.safeParse(await c.req.json().catch(() => ({})))
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }

        const current = store.assistantProposals.get(id, namespace)
        if (!current) {
            return c.json({ error: 'Proposal not found' }, 404)
        }
        const denied = assertOwnedWorkspaceUser(c, current.workspaceUserId)
        if (denied) return denied

        const service = getProactiveAssistant()
        if (service) {
            const outcome = service.rejectProposal(namespace, id, {
                note: parsed.data.note,
                callerWorkspaceUserId: current.workspaceUserId
            })
            if (!outcome.ok) {
                return c.json(
                    outcome.proposal
                        ? { error: outcome.error, proposal: toAssistantProposal(outcome.proposal) }
                        : { error: outcome.error },
                    outcome.status
                )
            }
            const response: RejectAssistantProposalResponse = {
                proposal: toAssistantProposal(outcome.proposal)
            }
            return c.json(response)
        }

        const rejected = store.assistantProposals.updateDecision(id, namespace, 'rejected', {
            decisionNote: parsed.data.note ?? null
        })
        if (!rejected) {
            return c.json({ error: 'Proposal is no longer open' }, 409)
        }
        publish({
            type: 'assistant-proposals-updated',
            namespace,
            workspaceUserId: rejected.workspaceUserId,
            proposalId: rejected.id
        })
        const response: RejectAssistantProposalResponse = {
            proposal: toAssistantProposal(rejected)
        }
        return c.json(response)
    })

    return app
}
