import { randomUUID } from 'node:crypto'
import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentBackend, PermissionRequest, PermissionResponse } from '@/agent/types'
import type { PermissionMode } from '@hapi/protocol/types'
import { deriveToolInput, deriveToolName } from '@/agent/utils'
import { logger } from '@/ui/logger'
import { settleRequestsOfPreviousAgentProcess } from '@/modules/common/permission/settleStaleRequests'
import {
    BasePermissionHandler,
    type AutoApprovalDecision,
    type AutoApprovalRuleSet,
    type PendingPermissionRequest,
    type PermissionCompletion
} from './BasePermissionHandler'

interface PermissionResponseMessage {
    id: string
    approved: boolean
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    reason?: string
    answers?: Record<string, string[]>
}

export type UserAnswer = {
    decision: NonNullable<PermissionResponseMessage['decision']>
    answers?: Record<string, string[]>
}

function pickOptionId(request: PermissionRequest, preferredKinds: string[]): string | null {
    for (const kind of preferredKinds) {
        const match = request.options.find((option) => option.kind === kind)
        if (match) return match.optionId
    }
    return request.options[0]?.optionId ?? null
}

function mapDecisionToOutcome(
    request: PermissionRequest,
    decision: PermissionResponseMessage['decision']
): PermissionResponse {
    if (decision === 'abort') return { outcome: 'cancelled' }
    if (decision === 'approved_for_session') {
        const optionId = pickOptionId(request, ['allow_always', 'allow_once'])
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
    }
    if (decision === 'approved') {
        const optionId = pickOptionId(request, ['allow_once', 'allow_always'])
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
    }
    const optionId = pickOptionId(request, ['reject_once', 'reject_always'])
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
}

/** Identity of a request for "allow for this session": same kind and same
 *  derived name (ACP titles carry the command line or the target path). */
function sessionApprovalKey(request: PermissionRequest, toolName: string): string {
    return `${request.kind ?? ''}\u0000${toolName}`
}

/**
 * The hub tool an ACP request is for, when it is one: agy titles MCP calls
 * `mcp_<server>_<tool>` ("Run mcp_dugong_ping_peer").
 */
export function hapiToolOfAcpRequest(request: Pick<PermissionRequest, 'title'>, toolName: string): string | null {
    const match = /\bmcp_dugong_([a-z_]+)/.exec(`${request.title ?? ''} ${toolName}`)
    return match ? match[1] : null
}

/** Hub tools that show the person a local file; they still ask under the assistant. */
const ASKING_HAPI_TOOLS = new Set(['display_media', 'display_video'])

/** Requests raised by `askHapiTool` carry this tool-name prefix. */
const HAPI_TOOL_ID_PREFIX = 'mcp__dugong__'

/** Shared HAPI permission bridge for ACP agents with one-shot choices. */
export class AcpPermissionHandler extends BasePermissionHandler<PermissionResponseMessage, PermissionCompletion> {
    private readonly pendingBackendRequests = new Map<string, PermissionRequest>()
    /** "Allow for session" grants HAPI keeps itself, for agents (such as agy)
     *  that offer no `allow_always` option of their own. */
    private readonly sessionApprovals = new Set<string>()
    private readonly userWaitEnds = new Map<string, () => void>()
    private readonly userQuestions = new Map<string, (answer: UserAnswer) => void>()
    // Clients hide a pending request whose id was already completed.
    private readonly usedIds = new Set<string>()

    constructor(
        session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode: () => PermissionMode | undefined,
        private readonly options: {
            /**
             * Task assistant: hub tools are let through here, because the
             * confirm-first ones ask in the MCP server (`askHapiTool`) instead.
             */
            assistant?: boolean
            // Agents that title requests with free text (agy: the command
            // line) turn off the HAPI tool-name hints, which could match it.
            autoApprovalRules?: AutoApprovalRuleSet
            // A long-lived agent process outlives mode switches, so automatic
            // approvals must not leave standing grants behind.
            autoApproveOnce?: boolean
            // Questions need the user's answer in every mode.
            requiresUser?: (request: PermissionRequest) => boolean
            // Called when a request starts waiting for the user; the returned
            // callback runs once it is answered (agents timing their own work).
            onUserWait?: () => () => void
            // Called synchronously when a permission 'abort' decision cancels
            // the prompt through the backend directly (never via the
            // launcher's abort handler). Flavors that track cancels — e.g.
            // dsh's implicit session-end detection on custom wrappers that
            // close the session on session/cancel — use this to arm their
            // detector for that cancel.
            onCancelIssued?: () => void
            // Optional per-request auto-approval override evaluated when `requiresUser` is false.
            resolveAutoApproval?: (
                request: PermissionRequest,
                mode: PermissionMode | undefined
            ) => AutoApprovalDecision | null
        } = {}
    ) {
        super(session)
        settleRequestsOfPreviousAgentProcess(this.backend, session)
        this.backend.onPermissionRequest((request) => this.handlePermissionRequest(request))
    }

    private handlePermissionRequest(request: PermissionRequest): void {
        const toolName = deriveToolName({
            title: request.title,
            kind: request.kind,
            rawInput: request.rawInput
        })
        const toolInput = deriveToolInput(request)
        const hapiTool = this.options.assistant ? hapiToolOfAcpRequest(request, toolName) : null
        if (hapiTool && !ASKING_HAPI_TOOLS.has(hapiTool)) {
            void this.autoApprove(request, toolName, toolInput, 'approved')
            return
        }
        const mode = this.getPermissionMode()
        const autoDecision = this.options.requiresUser?.(request)
            ? null
            : (
                this.options.resolveAutoApproval?.(request, mode)
                ?? this.resolveAutoApprovalDecision(
                    mode,
                    toolName,
                    request.toolCallId,
                    this.options.autoApprovalRules
                )
                ?? (this.sessionApprovals.has(sessionApprovalKey(request, toolName)) ? 'approved_for_session' : null)
            )
        if (autoDecision) {
            const decision = this.options.autoApproveOnce && autoDecision === 'approved_for_session'
                ? 'approved'
                : autoDecision
            void this.autoApprove(request, toolName, toolInput, decision)
            return
        }

        this.pendingBackendRequests.set(request.id, request)
        this.usedIds.add(request.id)
        this.startUserWait(request.id)
        this.addPendingRequest(request.id, toolName, toolInput, {
            resolve: () => {},
            reject: () => {}
        }, request.toolCallId)
        logger.debug(`[ACP] Permission request queued for ${toolName} (${request.id})`)
    }

    /**
     * Ask the person about a hub tool (`mcp__dugong__<name>`) the agent is
     * calling. Settles with their answer; rejects when it is canceled. Outlives
     * the turn that asked: only an abort or the session's end cancels it.
     */
    askHapiTool(toolId: string, input: unknown): Promise<PermissionCompletion> {
        return new Promise((resolve, reject) => {
            this.addPendingRequest(randomUUID(), toolId, input, { resolve, reject })
        })
    }

    private async autoApprove(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown,
        decision: AutoApprovalDecision
    ): Promise<void> {
        await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
        const timestamp = Date.now()
        this.client.updateAgentState((currentState) => ({
            ...currentState,
            completedRequests: {
                ...currentState.completedRequests,
                [request.id]: {
                    tool: toolName,
                    toolCallId: request.toolCallId,
                    arguments: toolInput,
                    createdAt: timestamp,
                    completedAt: timestamp,
                    status: 'approved',
                    decision
                }
            }
        }))
    }

    /**
     * A question the agent asks the user, shown as `toolName` with `input`.
     * Never answered automatically, whatever the permission mode.
     */
    askUser(id: string, toolName: string, input: unknown, toolCallId?: string): Promise<UserAnswer> {
        return new Promise((resolve) => {
            this.userQuestions.set(id, resolve)
            this.usedIds.add(id)
            this.startUserWait(id)
            this.addPendingRequest(id, toolName, input, { resolve: () => {}, reject: () => {} }, toolCallId)
        })
    }

    protected async handlePermissionResponse(
        response: PermissionResponseMessage,
        pending: PendingPermissionRequest<PermissionCompletion>
    ): Promise<PermissionCompletion> {
        const question = this.userQuestions.get(response.id)
        if (question) {
            this.userQuestions.delete(response.id)
            const decision = response.decision ?? (response.approved ? 'approved' : 'denied')
            this.endUserWait(response.id)
            question(response.answers ? { decision, answers: response.answers } : { decision })
            const answered: PermissionCompletion = {
                status: response.approved ? 'approved' : 'denied',
                decision,
                reason: response.reason,
                answers: response.answers
            }
            pending.resolve(answered)
            return answered
        }
        const request = this.pendingBackendRequests.get(response.id)
        this.pendingBackendRequests.delete(response.id)
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied')

        const completion: PermissionCompletion = {
            status: response.approved ? 'approved' : 'denied',
            decision,
            reason: response.reason
        }

        if (decision === 'approved_for_session' && request
            && !request.options.some((option) => option.kind === 'allow_always')) {
            this.sessionApprovals.add(sessionApprovalKey(request, pending.toolName))
        }
        // Record the decision before answering the agent: a turn that ends right
        // after the answer runs cancelAll('Prompt finished'), which would
        // otherwise mark this still-listed request as canceled.
        this.finalizeRequest(response.id, completion)
        if (decision === 'abort' && request) {
            this.options.onCancelIssued?.()
            await this.backend.cancelPrompt(request.sessionId)
        }
        if (request) {
            await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
        }
        this.endUserWait(response.id)
        pending.resolve(completion)

        return completion
    }

    protected handleMissingPendingResponse(response: PermissionResponseMessage): void {
        logger.debug('[ACP] Permission response received for unknown request', response.id)
    }

    private startUserWait(id: string): void {
        const end = this.options.onUserWait?.()
        if (end) this.userWaitEnds.set(id, end)
    }

    private endUserWait(id: string): void {
        const end = this.userWaitEnds.get(id)
        this.userWaitEnds.delete(id)
        end?.()
    }

    /** Whether a request with this id is open or was already shown. */
    isUsed(id: string): boolean {
        return this.usedIds.has(id) || this.pendingRequests.has(id)
    }

    hasPendingRequests(): boolean {
        return this.pendingBackendRequests.size > 0 || this.userQuestions.size > 0
    }

    /**
     * `keepHapiAsks`: leave `askHapiTool` requests standing, for the end of a
     * turn; the person may answer them long after it.
     */
    async cancelAll(reason: string, options: { keepHapiAsks?: boolean } = {}): Promise<void> {
        // Questions first: answering them cannot fail, while a permission
        // reply can throw once the agent process is gone.
        const questions = Array.from(this.userQuestions.entries())
        this.userQuestions.clear()
        for (const [id, answer] of questions) {
            this.endUserWait(id)
            answer({ decision: 'abort' })
        }
        const pending = Array.from(this.pendingBackendRequests.values())
        this.pendingBackendRequests.clear()
        for (const request of pending) {
            await this.backend.respondToPermission(request.sessionId, request, { outcome: 'cancelled' })
            this.endUserWait(request.id)
        }
        this.cancelPendingRequests({
            completedReason: reason,
            rejectMessage: reason,
            decision: 'abort',
            ...(options.keepHapiAsks ? { filter: (toolName: string) => !toolName.startsWith(HAPI_TOOL_ID_PREFIX) } : {})
        })
    }
}
