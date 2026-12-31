import { z } from 'zod'
import { assistantSystemNoticeKind, type AssistantMemory } from './assistant'
import type { Task } from './task'
import { GOAL_EVENT_MARKER, GOAL_KICKOFF_MARKER } from './taskGoal'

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
    skillName: z.string().trim().min(1).max(128).nullable().optional(),
    /** When true (default), immediately start `lint`/`rule`/`skill` learning cards if a runner is online; false keeps them in `backlog`. */
    start: z.boolean().optional()
})
export type ApplyCorrectionRequest = z.infer<typeof ApplyCorrectionRequestSchema>

export type ApplyCorrectionResponse =
    | { target: 'memory'; memory: AssistantMemory }
    | { target: Exclude<CorrectionTarget, 'memory'>; task: Task; started?: boolean; startError?: string | null }

export const AutoSavedMemorySummarySchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    scope: z.literal('repo')
})
export type AutoSavedMemorySummary = z.infer<typeof AutoSavedMemorySummarySchema>

export const AutoMemoryCorrectionRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    sessionId: z.string().min(1),
    messageText: z.string().trim().min(1).max(CORRECTION_MESSAGE_MAX_LENGTH),
    messageSeq: z.number().int().positive().nullable().optional(),
    messageId: z.string().trim().min(1).max(128).optional()
})
export type AutoMemoryCorrectionRequest = z.infer<typeof AutoMemoryCorrectionRequestSchema>

export type AutoMemoryCorrectionSkippedReason =
    | 'low_confidence'
    | 'no_workdir'
    | 'session_cap'
    | 'assistant_session'

export type AutoMemoryCorrectionResponse = {
    saved: boolean
    deduped: boolean
    memory: AssistantMemory | null
    skippedReason?: AutoMemoryCorrectionSkippedReason
}

// ---- High-confidence silent correction & substantive rejection gates ------

export const MIN_SUBSTANTIVE_REJECTION_CHARS = 8
const MIN_HIGH_CONFIDENCE_CORRECTION_CHARS = 10
const MAX_HIGH_CONFIDENCE_CORRECTION_CHARS = 600
const MAX_HIGH_CONFIDENCE_CORRECTION_LINES = 4
const BARE_SLASH_OR_SKILL_RE = /^[/$][^\s]+$/

const HIGH_CONFIDENCE_CORRECTION_RULES: ReadonlyArray<{ id: string; pattern: RegExp }> = [
    {
        id: 'zh_standing_directive',
        pattern: /(?:以后|今后|往后|下次|从现在开始)\s*(?:都|一律|统一|必须|务必|请|别|不要|别再|不要再|严禁|禁止)/
    },
    {
        id: 'zh_remember_directive',
        pattern: /(?:记住|切记|请记住|记下来)\s*(?:以后|下次|不要|别|必须|一律|统一|务必|永远|千万别)/
    },
    {
        id: 'zh_strict_convention',
        pattern: /(?:千万别|千万不要|严禁|永远不要|永远别|一律不要|一律用|一律使用|统一用|统一使用)[^\s。！？!?\n]{2,}/
    },
    {
        id: 'zh_forbid_repeat',
        pattern: /(?:不要再|别再)[^\s。！？!?\n]{3,}/
    },
    {
        id: 'en_standing_directive',
        pattern: /\b(?:from now on|going forward|as a rule|always remember|remember to (?:always|never))\b/i
    },
    {
        id: 'en_strict_convention',
        pattern: /\b(?:don'?t ever|do not ever|never ever|please never|must never|must always|please always|stop using|always\s+(?:use|run|keep|check|verify|include|prefer|attach|write)|never\s+(?:use|run|put|write|edit|modify|hardcode|touch|push|delete|remove|commit|deploy))\b/i
    }
]

function hasEnoughSubstantiveChars(text: string): boolean {
    const tokens = text.match(/[\p{L}\p{N}]/gu) ?? []
    if (tokens.length < 4) return false
    const distinct = new Set(tokens.map((ch) => ch.toLowerCase()))
    return distinct.size >= 4
}

/**
 * Whether a handoff rejection reason is substantive enough to silently persist
 * into repository feedback memory (avoids short/filler rejections like "重来").
 */
export function isSubstantiveHandoffRejection(rawText: string | null | undefined): boolean {
    if (!rawText) return false
    const trimmed = rawText.trim()
    if (trimmed.length < MIN_SUBSTANTIVE_REJECTION_CHARS || trimmed.length > CORRECTION_MESSAGE_MAX_LENGTH) {
        return false
    }
    if (BARE_SLASH_OR_SKILL_RE.test(trimmed)) return false
    return hasEnoughSubstantiveChars(trimmed)
}

export type HighConfidenceCorrectionResult = {
    matched: boolean
    signals: string[]
    summary: string
}

/**
 * High-precision gate for silently saving an explicit long-term convention or
 * standing prohibition from chat directly into repo feedback memory.
 * Deliberately excludes questions, code blocks, short replies, and one-off remarks.
 */
export function detectHighConfidenceCorrection(
    rawText: string | null | undefined
): HighConfidenceCorrectionResult {
    if (!rawText) return { matched: false, signals: [], summary: '' }
    const trimmed = rawText.trim()
    if (
        trimmed.length < MIN_HIGH_CONFIDENCE_CORRECTION_CHARS
        || trimmed.length > MAX_HIGH_CONFIDENCE_CORRECTION_CHARS
    ) {
        return { matched: false, signals: [], summary: '' }
    }
    if (trimmed.includes('```')) return { matched: false, signals: [], summary: '' }
    if (BARE_SLASH_OR_SKILL_RE.test(trimmed)) return { matched: false, signals: [], summary: '' }
    if (/[?？]$/.test(trimmed)) return { matched: false, signals: [], summary: '' }
    if (
        trimmed.startsWith('验收打回（')
        || trimmed.startsWith(GOAL_EVENT_MARKER)
        || trimmed.startsWith(GOAL_KICKOFF_MARKER)
        || trimmed.includes('<task-context>')
        || assistantSystemNoticeKind(trimmed) !== null
    ) {
        return { matched: false, signals: [], summary: '' }
    }

    const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0)
    if (nonEmptyLines.length > MAX_HIGH_CONFIDENCE_CORRECTION_LINES) {
        return { matched: false, signals: [], summary: '' }
    }
    if (!hasEnoughSubstantiveChars(trimmed)) {
        return { matched: false, signals: [], summary: '' }
    }

    const collapsed = trimmed.replace(/\s+/g, ' ').trim()
    const signals: string[] = []
    for (const rule of HIGH_CONFIDENCE_CORRECTION_RULES) {
        if (rule.pattern.test(collapsed)) {
            signals.push(rule.id)
        }
    }
    if (signals.length === 0) {
        return { matched: false, signals: [], summary: '' }
    }
    const summary = collapsed.length > 240 ? `${collapsed.slice(0, 239).trimEnd()}…` : collapsed
    return { matched: true, signals, summary }
}
