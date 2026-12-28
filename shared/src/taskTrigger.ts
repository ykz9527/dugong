import { z } from 'zod'
import { TaskSpawnConfigSchema } from './task'

/**
 * dugong 2.0 F10 external event triggers (`docs/dugong-2.0/factory-gap-analysis.md` §2 F10).
 *
 * Intranet-safe GitHub polling triggers that turn external events (labeled open
 * issues or main-branch CI failures) into deduplicated worktree task cards.
 * Pilot-only and scoped to the git-host owner namespace (`default`).
 */

export const TASK_TRIGGER_KINDS = ['github_issue_label', 'github_ci_failure'] as const
export type TaskTriggerKind = typeof TASK_TRIGGER_KINDS[number]
export const TaskTriggerKindSchema = z.enum(TASK_TRIGGER_KINDS)

export const TASK_TRIGGER_EVENT_STATUSES = ['created', 'started', 'start_failed'] as const
export type TaskTriggerEventStatus = typeof TASK_TRIGGER_EVENT_STATUSES[number]
export const TaskTriggerEventStatusSchema = z.enum(TASK_TRIGGER_EVENT_STATUSES)

export const TASK_TRIGGER_DEFAULT_POLL_SEC = 120
export const TASK_TRIGGER_MIN_POLL_SEC = 30
export const TASK_TRIGGER_MAX_POLL_SEC = 3600
export const TASK_TRIGGER_DEFAULT_LABEL = 'dugong'
export const TASK_TRIGGER_DEFAULT_BRANCH = 'main'

export type NormalizedTriggerRepo = {
    repoUrl: string
    host: string
    owner: string
    repo: string
    displaySlug: string
}

const VALID_SEGMENT = /^[A-Za-z0-9._-]+$/

function buildNormalizedRepo(host: string, owner: string, repo: string): NormalizedTriggerRepo | null {
    const cleanHost = host.trim().toLowerCase()
    const cleanOwner = owner.trim()
    const cleanRepo = repo.trim().replace(/\.git$/i, '')
    if (!cleanHost || !cleanOwner || !cleanRepo) return null
    if (!VALID_SEGMENT.test(cleanOwner) || !VALID_SEGMENT.test(cleanRepo)) return null
    if (cleanOwner === '.' || cleanOwner === '..' || cleanRepo === '.' || cleanRepo === '..') return null
    const repoUrl = `https://${cleanHost}/${cleanOwner}/${cleanRepo}`
    const displaySlug = cleanHost === 'github.com'
        ? `${cleanOwner}/${cleanRepo}`
        : `${cleanHost}/${cleanOwner}/${cleanRepo}`
    return { repoUrl, host: cleanHost, owner: cleanOwner, repo: cleanRepo, displaySlug }
}

/**
 * Normalize shorthand (`owner/repo`), HTTPS, SSH, or SCP-style Git remotes into
 * a canonical HTTPS repo URL suitable for `resolveGitHostTarget`.
 */
export function normalizeTriggerRepoUrl(raw: string): NormalizedTriggerRepo | null {
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('~') || trimmed.startsWith('.')) {
        return null
    }

    // Short GitHub form: owner/repo
    if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(trimmed)) {
        const [owner, repo] = trimmed.split('/')
        return buildNormalizedRepo('github.com', owner, repo)
    }

    // SCP-like SSH form: git@host:owner/repo(.git)
    const scpMatch = /^(?:[^@/]+@)?([^:/]+):(?!\/)([^/]+)\/([^/]+)$/.exec(trimmed)
    if (scpMatch) {
        return buildNormalizedRepo(scpMatch[1], scpMatch[2], scpMatch[3])
    }

    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
            return null
        }
        const segments = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
        if (segments.length !== 2) return null
        return buildNormalizedRepo(parsed.hostname, segments[0], segments[1])
    } catch {
        return null
    }
}

export function defaultTriggerName(input: {
    repoSlug: string
    kind: TaskTriggerKind
    label?: string | null
    branch?: string | null
}): string {
    if (input.kind === 'github_issue_label') {
        const label = input.label?.trim() || TASK_TRIGGER_DEFAULT_LABEL
        return `${input.repoSlug} · #${label}`
    }
    const branch = input.branch?.trim() || TASK_TRIGGER_DEFAULT_BRANCH
    return `${input.repoSlug} · CI (${branch})`
}

export const TaskTriggerSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    workspaceUserId: z.string(),
    name: z.string(),
    kind: TaskTriggerKindSchema,
    repoUrl: z.string(),
    repoSlug: z.string(),
    label: z.string().nullable(),
    branch: z.string().nullable(),
    workdir: z.string(),
    machineId: z.string().nullable(),
    baseRef: z.string().nullable(),
    spawn: TaskSpawnConfigSchema,
    promptTemplate: z.string().nullable(),
    autoStart: z.boolean(),
    enabled: z.boolean(),
    pollIntervalSec: z.number().int().min(TASK_TRIGGER_MIN_POLL_SEC).max(TASK_TRIGGER_MAX_POLL_SEC),
    lastPolledAt: z.number().int().nonnegative().nullable(),
    lastTriggeredAt: z.number().int().nonnegative().nullable(),
    lastError: z.string().nullable(),
    triggeredCount: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative()
})
export type TaskTrigger = z.infer<typeof TaskTriggerSchema>

export const TaskTriggerEventSchema = z.object({
    id: z.string(),
    triggerId: z.string(),
    eventKey: z.string(),
    eventTitle: z.string(),
    eventUrl: z.string().nullable(),
    taskId: z.string().nullable(),
    taskSessionId: z.string().nullable(),
    status: TaskTriggerEventStatusSchema,
    error: z.string().nullable(),
    createdAt: z.number().int().nonnegative()
})
export type TaskTriggerEvent = z.infer<typeof TaskTriggerEventSchema>

export const TaskTriggerCreateRequestSchema = z.object({
    workspaceUserId: z.string().min(1),
    name: z.string().trim().max(120).optional(),
    kind: TaskTriggerKindSchema,
    repoUrl: z.string().trim().max(300).nullable().optional(),
    label: z.string().trim().max(100).nullable().optional(),
    branch: z.string().trim().max(120).nullable().optional(),
    workdir: z.string().trim().min(1).max(1000),
    machineId: z.string().trim().min(1).nullable().optional(),
    baseRef: z.string().trim().max(120).nullable().optional(),
    spawn: TaskSpawnConfigSchema.optional(),
    promptTemplate: z.string().trim().max(4000).nullable().optional(),
    autoStart: z.boolean().optional(),
    enabled: z.boolean().optional(),
    pollIntervalSec: z.number().int().min(TASK_TRIGGER_MIN_POLL_SEC).max(TASK_TRIGGER_MAX_POLL_SEC).optional()
})
export type TaskTriggerCreateRequest = z.infer<typeof TaskTriggerCreateRequestSchema>

export const TaskTriggerUpdateRequestSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    repoUrl: z.string().trim().min(1).max(300).optional(),
    label: z.string().trim().max(100).nullable().optional(),
    branch: z.string().trim().max(120).nullable().optional(),
    workdir: z.string().trim().min(1).max(1000).optional(),
    machineId: z.string().trim().min(1).nullable().optional(),
    baseRef: z.string().trim().max(120).nullable().optional(),
    spawn: TaskSpawnConfigSchema.optional(),
    promptTemplate: z.string().trim().max(4000).nullable().optional(),
    autoStart: z.boolean().optional(),
    enabled: z.boolean().optional(),
    pollIntervalSec: z.number().int().min(TASK_TRIGGER_MIN_POLL_SEC).max(TASK_TRIGGER_MAX_POLL_SEC).optional()
})
export type TaskTriggerUpdateRequest = z.infer<typeof TaskTriggerUpdateRequestSchema>

export const TaskTriggerListResponseSchema = z.object({
    triggers: z.array(TaskTriggerSchema),
    recentEvents: z.array(TaskTriggerEventSchema),
    hasGithubToken: z.boolean()
})
export type TaskTriggerListResponse = z.infer<typeof TaskTriggerListResponseSchema>

export const TaskTriggerPollResponseSchema = z.object({
    trigger: TaskTriggerSchema,
    createdCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    events: z.array(TaskTriggerEventSchema),
    error: z.string().nullable()
})
export type TaskTriggerPollResponse = z.infer<typeof TaskTriggerPollResponseSchema>
