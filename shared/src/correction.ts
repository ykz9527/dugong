import { z } from 'zod'
import type { AssistantMemory } from './assistant'
import type { Task } from './task'

/**
 * dugong 2.0 "mark as correction" (`docs/dugong-2.0/frontend-changes.html` §5):
 * turn a user's correction message into durable repository rules, lint checks,
 * skills, or assistant feedback memory so future cards stop repeating the same
 * mistake.
 */

export const CORRECTION_TARGETS = ['lint', 'rule', 'skill', 'memory'] as const
export const CorrectionTargetSchema = z.enum(CORRECTION_TARGETS)
export type CorrectionTarget = z.infer<typeof CorrectionTargetSchema>

export const CORRECTION_TITLE_MAX_LENGTH = 80
export const CORRECTION_DESCRIPTION_MAX_LENGTH = 200
export const CORRECTION_CONTENT_MAX_LENGTH = 6000
export const CORRECTION_MESSAGE_MAX_LENGTH = 4000

const singleLineTitleField = z.string().trim().min(1).max(CORRECTION_TITLE_MAX_LENGTH)
    .refine((value) => !/[\r\n]/.test(value), 'Title must be a single line')
const singleLineDescriptionField = z.string().trim().min(1).max(CORRECTION_DESCRIPTION_MAX_LENGTH)
    .refine((value) => !/[\r\n]/.test(value), 'Description must be a single line')

export const SuggestCorrectionRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    sessionId: z.string().min(1),
    messageText: z.string().trim().min(1).max(CORRECTION_MESSAGE_MAX_LENGTH),
    messageSeq: z.number().int().positive().nullable().optional()
})
export type SuggestCorrectionRequest = z.infer<typeof SuggestCorrectionRequestSchema>

export const CorrectionSkillOptionSchema = z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    repoId: z.string().min(1),
    repoName: z.string().min(1),
    source: z.enum(['personal', 'team']),
    relativePath: z.string().min(1)
})
export type CorrectionSkillOption = z.infer<typeof CorrectionSkillOptionSchema>

export const CorrectionSkillRepoOptionSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    scope: z.enum(['user', 'team']),
    writable: z.boolean()
})
export type CorrectionSkillRepoOption = z.infer<typeof CorrectionSkillRepoOptionSchema>

export const CorrectionSuggestionSchema = z.object({
    target: CorrectionTargetSchema,
    reason: z.string().max(400),
    title: singleLineTitleField,
    description: singleLineDescriptionField,
    content: z.string().trim().min(1).max(CORRECTION_CONTENT_MAX_LENGTH),
    source: z.enum(['model', 'fallback']),
    model: z.string().nullable(),
    skillAction: z.enum(['refine', 'create']).nullable().optional(),
    skillName: z.string().trim().min(1).max(128).nullable().optional(),
    skillRepoId: z.string().trim().min(1).nullable().optional()
})
export type CorrectionSuggestion = z.infer<typeof CorrectionSuggestionSchema>

export type SuggestCorrectionResponse = {
    suggestion: CorrectionSuggestion
    workdir: string | null
    skillRepos?: CorrectionSkillRepoOption[]
    skills?: CorrectionSkillOption[]
}

export const ApplyCorrectionRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    sessionId: z.string().min(1),
    target: CorrectionTargetSchema,
    title: singleLineTitleField,
    description: singleLineDescriptionField,
    content: z.string().trim().min(1).max(CORRECTION_CONTENT_MAX_LENGTH),
    originalMessage: z.string().trim().min(1).max(CORRECTION_MESSAGE_MAX_LENGTH).optional(),
    messageSeq: z.number().int().positive().nullable().optional(),
    memoryScope: z.enum(['repo', 'user']).optional(),
    skillRepoId: z.string().trim().min(1).nullable().optional(),
    skillName: z.string().trim().min(1).max(128).nullable().optional()
})
export type ApplyCorrectionRequest = z.infer<typeof ApplyCorrectionRequestSchema>

export type ApplyCorrectionResponse =
    | { target: 'memory'; memory: AssistantMemory }
    | { target: Exclude<CorrectionTarget, 'memory'>; task: Task; started?: boolean; startError?: string | null }
