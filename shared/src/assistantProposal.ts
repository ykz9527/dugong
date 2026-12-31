import { z } from 'zod'
import { CreatableAgentFlavorSchema } from './modes'

/**
 * Proactive personal assistant proposals (pre-execution approval cards).
 *
 * Unlike `AssistantQuestion` (where the assistant already acted and asks for
 * post-hoc confirmation), an `AssistantProposal` represents a structured,
 * typed action that waits for the owner's one-click approval before running.
 * Every executable payload is strictly enumerated here — never arbitrary shell.
 */

export const ASSISTANT_PROPOSAL_KINDS = [
    'batch_merge',
    'recover_stalled',
    'recover_quota',
    'codify_correction',
    'gardener_fix',
    'create_goal',
    'custom'
] as const
export const AssistantProposalKindSchema = z.enum(ASSISTANT_PROPOSAL_KINDS)
export type AssistantProposalKind = z.infer<typeof AssistantProposalKindSchema>

export const ASSISTANT_PROPOSAL_SEVERITIES = ['info', 'attention', 'urgent'] as const
export const AssistantProposalSeveritySchema = z.enum(ASSISTANT_PROPOSAL_SEVERITIES)
export type AssistantProposalSeverity = z.infer<typeof AssistantProposalSeveritySchema>

export const ASSISTANT_PROPOSAL_STATUSES = [
    'open',
    'approved',
    'rejected',
    'executed',
    'failed',
    'expired'
] as const
export const AssistantProposalStatusSchema = z.enum(ASSISTANT_PROPOSAL_STATUSES)
export type AssistantProposalStatus = z.infer<typeof AssistantProposalStatusSchema>

export const ASSISTANT_PROPOSAL_TITLE_MAX_LENGTH = 200
export const ASSISTANT_PROPOSAL_SUMMARY_MAX_LENGTH = 1000
export const ASSISTANT_PROPOSAL_RATIONALE_MAX_LENGTH = 2000
export const ASSISTANT_PROPOSAL_DEDUPE_KEY_MAX_LENGTH = 200
export const ASSISTANT_PROPOSAL_NOTE_MAX_LENGTH = 1000

const nonEmptyLine = (max: number) => z.string().trim().min(1).max(max)

export const AssistantProposalBatchMergeActionSchema = z.object({
    type: z.literal('batch_merge'),
    taskIds: z.array(z.string().trim().min(1)).min(1).max(20)
        .describe('Task ids whose open green PRs should be merged sequentially'),
    deploy: z.boolean().optional()
        .describe('Trigger post-merge deploy check when eligible')
})

export const AssistantProposalRecoverStalledActionSchema = z.object({
    type: z.literal('recover_stalled'),
    taskId: z.string().trim().min(1).describe('Stalled task id'),
    mode: z.enum(['cancel', 'restart', 'handoff'])
        .describe('Recovery action: cancel, restart, or handoff to another agent'),
    targetFlavor: CreatableAgentFlavorSchema.optional()
        .describe('Target agent flavor when mode is handoff')
})

export const AssistantProposalRecoverQuotaActionSchema = z.object({
    type: z.literal('recover_quota'),
    taskId: z.string().trim().min(1).describe('Task id blocked by quota or auth'),
    targetFlavor: CreatableAgentFlavorSchema.optional()
        .describe('Target agent flavor to hand off to')
})

export const AssistantProposalCodifyCorrectionActionSchema = z.object({
    type: z.literal('codify_correction'),
    workdir: nonEmptyLine(1000).describe('Repository directory inside the person\'s workspace paths'),
    target: z.enum(['lint', 'rule', 'skill', 'memory'])
        .describe('Where to persist the lesson: memory writes directly; lint/rule/skill opens a worktree card'),
    title: nonEmptyLine(200).describe('Short lesson title'),
    description: nonEmptyLine(400).describe('One-line description of the lesson'),
    content: nonEmptyLine(8000).describe('Concrete rule/lesson body'),
    autoStart: z.boolean().optional()
        .describe('Start the generated worktree card immediately (for lint/rule/skill)')
})

export const AssistantProposalGardenerFixActionSchema = z.object({
    type: z.literal('gardener_fix'),
    configId: z.string().trim().min(1).optional().describe('Gardener config id, if known'),
    workdir: nonEmptyLine(1000).describe('Repository directory inside the person\'s workspace paths'),
    title: nonEmptyLine(200).describe('Cleanup/fix card title'),
    prompt: nonEmptyLine(20_000).describe('Actionable prompt for the cleanup/fix card'),
    autoStart: z.boolean().optional().describe('Start the fix card immediately')
})

export const AssistantProposalCreateGoalActionSchema = z.object({
    type: z.literal('create_goal'),
    workdir: nonEmptyLine(1000).describe('Repository directory inside the person\'s workspace paths'),
    title: nonEmptyLine(200).optional().describe('Optional short goal title'),
    text: nonEmptyLine(20_000).describe('Goal objective description')
})

export const AssistantProposalCustomActionSchema = z.object({
    type: z.literal('custom'),
    instruction: nonEmptyLine(8000)
        .describe('Approved instruction sent back to the personal assistant session for execution')
})

export const AssistantProposalActionSchema = z.discriminatedUnion('type', [
    AssistantProposalBatchMergeActionSchema,
    AssistantProposalRecoverStalledActionSchema,
    AssistantProposalRecoverQuotaActionSchema,
    AssistantProposalCodifyCorrectionActionSchema,
    AssistantProposalGardenerFixActionSchema,
    AssistantProposalCreateGoalActionSchema,
    AssistantProposalCustomActionSchema
])
export type AssistantProposalAction = z.infer<typeof AssistantProposalActionSchema>

export const AssistantProposalExecutionResultSchema = z.object({
    ok: z.boolean(),
    summary: z.string(),
    details: z.array(z.string()).optional(),
    createdTaskId: z.string().optional(),
    createdSessionId: z.string().optional(),
    createdGoalId: z.string().optional(),
    createdMemoryId: z.string().optional(),
    mergedTaskIds: z.array(z.string()).optional(),
    failedItems: z.array(z.object({
        id: z.string(),
        error: z.string()
    })).optional(),
    error: z.string().optional()
})
export type AssistantProposalExecutionResult = z.infer<typeof AssistantProposalExecutionResultSchema>

export const AssistantProposalSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    kind: AssistantProposalKindSchema,
    severity: AssistantProposalSeveritySchema,
    title: z.string(),
    summary: z.string(),
    rationale: z.string(),
    action: AssistantProposalActionSchema,
    dedupeKey: z.string().nullable(),
    status: AssistantProposalStatusSchema,
    decisionNote: z.string().nullable(),
    executionResult: AssistantProposalExecutionResultSchema.nullable(),
    sourceTrigger: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
    decidedAt: z.number().nullable(),
    expiresAt: z.number().nullable()
})
export type AssistantProposal = z.infer<typeof AssistantProposalSchema>

/** `propose_action` MCP tool input from the personal assistant. */
export const AssistantToolProposeActionSchema = z.object({
    kind: AssistantProposalKindSchema.optional()
        .describe('Proposal category; defaults to action.type when omitted'),
    severity: AssistantProposalSeveritySchema.optional()
        .describe('Urgency level: info, attention (default), or urgent'),
    title: nonEmptyLine(ASSISTANT_PROPOSAL_TITLE_MAX_LENGTH)
        .describe('Short, action-oriented proposal title'),
    summary: nonEmptyLine(ASSISTANT_PROPOSAL_SUMMARY_MAX_LENGTH)
        .describe('One-sentence summary of what will happen on approval'),
    rationale: nonEmptyLine(ASSISTANT_PROPOSAL_RATIONALE_MAX_LENGTH)
        .describe('Concise evidence-backed reason why this proposal matters now'),
    action: AssistantProposalActionSchema
        .describe('Strictly typed executable action payload'),
    dedupeKey: nonEmptyLine(ASSISTANT_PROPOSAL_DEDUPE_KEY_MAX_LENGTH).optional()
        .describe('Stable dedupe key to avoid repeating open or recently rejected proposals'),
    expiresInHours: z.number().min(1).max(168).optional()
        .describe('Hours until the proposal expires (default 24)'),
    sourceTrigger: nonEmptyLine(120).optional()
        .describe('Optional trigger source label, e.g. event or heartbeat')
})
export type AssistantToolProposeAction = z.infer<typeof AssistantToolProposeActionSchema>

export const RejectAssistantProposalRequestSchema = z.object({
    note: z.string().trim().max(ASSISTANT_PROPOSAL_NOTE_MAX_LENGTH).optional()
})
export type RejectAssistantProposalRequest = z.infer<typeof RejectAssistantProposalRequestSchema>

export type AssistantProposalListResponse = { proposals: AssistantProposal[] }
export type AssistantProposalResponse = { proposal: AssistantProposal }
export type ApproveAssistantProposalResponse = {
    proposal: AssistantProposal
    result: AssistantProposalExecutionResult
}
export type RejectAssistantProposalResponse = { proposal: AssistantProposal }
