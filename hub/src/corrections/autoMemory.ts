import {
    ASSISTANT_MEMORY_BODY_MAX_LENGTH,
    ASSISTANT_MEMORY_DESCRIPTION_MAX_LENGTH,
    ASSISTANT_MEMORY_NAME_MAX_LENGTH,
    assistantRepoKey,
    detectHighConfidenceCorrection,
    isSubstantiveHandoffRejection,
    type AssistantMemory,
    type AutoMemoryCorrectionSkippedReason,
    type AutoSavedMemorySummary
} from '@hapi/protocol'
import { AssistantMemoryNameTakenError, type Store } from '../store'
import type { SyncEvent } from '../sync/syncEngine'

export const MAX_AUTO_CHAT_MEMORIES_PER_SESSION = 3
export const MAX_AUTO_REJECT_MEMORIES_PER_SESSION = 5

function singleLine(text: string, max: number): string {
    const collapsed = text.replace(/\s+/g, ' ').trim()
    if (collapsed.length <= max) return collapsed
    return `${collapsed.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

function clipBody(text: string, max: number): string {
    const trimmed = text.trim()
    if (trimmed.length <= max) return trimmed
    return `${trimmed.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

/**
 * Canonical normalized fingerprint for deduplicating repeated feedback memories
 * across whitespace, casing, and punctuation variations.
 */
export function normalizeCorrectionDedupeKey(text: string): string {
    return text
        .toLowerCase()
        .replace(/[\s\p{P}\p{S}]+/gu, '')
        .trim()
}

export function createUniqueFeedbackMemory(
    store: Store,
    input: {
        namespace: string
        workspaceUserId: string
        scope: 'repo' | 'user'
        scopeRef: string
        name: string
        description: string
        body: string
        source: { sessionId: string; messageSeq: number | null } | null
    }
): AssistantMemory {
    const baseName = input.name.trim().slice(0, ASSISTANT_MEMORY_NAME_MAX_LENGTH)
    for (let attempt = 0; attempt <= 20; attempt += 1) {
        const suffix = attempt === 0 ? '' : ` (${attempt + 1})`
        const candidate = `${baseName.slice(0, Math.max(1, ASSISTANT_MEMORY_NAME_MAX_LENGTH - suffix.length)).trimEnd()}${suffix}`
        try {
            return store.assistant.createMemory({
                namespace: input.namespace,
                workspaceUserId: input.workspaceUserId,
                scope: input.scope,
                scopeRef: input.scopeRef,
                name: candidate,
                description: input.description,
                type: 'feedback',
                body: input.body,
                author: 'human',
                source: input.source
            })
        } catch (error) {
            if (!(error instanceof AssistantMemoryNameTakenError)) throw error
        }
    }
    const fallbackSuffix = ` (${Date.now().toString(36)})`
    const fallbackName = `${baseName.slice(0, Math.max(1, ASSISTANT_MEMORY_NAME_MAX_LENGTH - fallbackSuffix.length)).trimEnd()}${fallbackSuffix}`
    return store.assistant.createMemory({
        namespace: input.namespace,
        workspaceUserId: input.workspaceUserId,
        scope: input.scope,
        scopeRef: input.scopeRef,
        name: fallbackName,
        description: input.description,
        type: 'feedback',
        body: input.body,
        author: 'human',
        source: input.source
    })
}

export type SaveSilentRepoFeedbackMemoryResult =
    | { outcome: 'created'; memory: AssistantMemory; summary: AutoSavedMemorySummary; signals: string[] }
    | { outcome: 'deduped'; memory: AssistantMemory; signals: string[] }
    | { outcome: 'skipped'; reason: AutoMemoryCorrectionSkippedReason }

/**
 * Silently persist a deduplicated, repo-scoped `feedback` memory from either a
 * substantive handoff rejection or a high-confidence chat correction.
 *
 * Immediately available for injection into subsequent tasks in the same repo
 * via `taskMemories`, with per-session anti-spam caps and content deduplication.
 */
export function saveSilentRepoFeedbackMemory(input: {
    store: Store
    namespace: string
    workspaceUserId: string
    workdir: string | null | undefined
    rawText: string
    kind: 'handoff_reject' | 'chat_correction'
    sessionId?: string | null
    messageSeq?: number | null
    sourceTaskId?: string | null
    maxAutoPerSession?: number
    publish?: (event: SyncEvent) => void
}): SaveSilentRepoFeedbackMemoryResult {
    const trimmed = input.rawText.trim()
    let signals: string[] = []
    if (input.kind === 'chat_correction') {
        const detection = detectHighConfidenceCorrection(trimmed)
        if (!detection.matched) {
            return { outcome: 'skipped', reason: 'low_confidence' }
        }
        signals = detection.signals
    } else {
        if (!isSubstantiveHandoffRejection(trimmed)) {
            return { outcome: 'skipped', reason: 'low_confidence' }
        }
        signals = ['handoff_rejected']
    }

    const repoKey = input.workdir ? assistantRepoKey(input.workdir) : ''
    if (!repoKey) {
        return { outcome: 'skipped', reason: 'no_workdir' }
    }

    const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0) ?? trimmed
    const name = singleLine(firstLine, Math.min(60, ASSISTANT_MEMORY_NAME_MAX_LENGTH))
    const description = singleLine(trimmed, Math.min(160, ASSISTANT_MEMORY_DESCRIPTION_MAX_LENGTH))
    const body = clipBody(trimmed, ASSISTANT_MEMORY_BODY_MAX_LENGTH)
    if (!name || !description || !body) {
        return { outcome: 'skipped', reason: 'low_confidence' }
    }

    const dedupeFingerprint = normalizeCorrectionDedupeKey(body)
    const existingRepoMemories = input.store.assistant
        .listMemories(input.namespace, input.workspaceUserId)
        .filter((mem) => mem.scope === 'repo' && mem.scopeRef === repoKey && mem.type === 'feedback')

    // 1. Idempotent dedupe by exact message source or normalized body/description match.
    for (const existing of existingRepoMemories) {
        if (
            input.sessionId
            && typeof input.messageSeq === 'number'
            && existing.source?.sessionId === input.sessionId
            && existing.source?.messageSeq === input.messageSeq
        ) {
            return { outcome: 'deduped', memory: existing, signals }
        }
        if (
            dedupeFingerprint.length > 0
            && (
                normalizeCorrectionDedupeKey(existing.body) === dedupeFingerprint
                || normalizeCorrectionDedupeKey(existing.description) === dedupeFingerprint
            )
        ) {
            return { outcome: 'deduped', memory: existing, signals }
        }
    }

    // 2. Per-session anti-spam cap.
    const cap = input.maxAutoPerSession ?? (
        input.kind === 'chat_correction'
            ? MAX_AUTO_CHAT_MEMORIES_PER_SESSION
            : MAX_AUTO_REJECT_MEMORIES_PER_SESSION
    )
    if (input.sessionId && cap > 0) {
        const sessionCount = existingRepoMemories.filter(
            (mem) => mem.source?.sessionId === input.sessionId
        ).length
        if (sessionCount >= cap) {
            return { outcome: 'skipped', reason: 'session_cap' }
        }
    }

    const source = input.sessionId
        ? { sessionId: input.sessionId, messageSeq: input.messageSeq ?? null }
        : null

    const memory = createUniqueFeedbackMemory(input.store, {
        namespace: input.namespace,
        workspaceUserId: input.workspaceUserId,
        scope: 'repo',
        scopeRef: repoKey,
        name,
        description,
        body,
        source
    })

    input.store.taskCorrections.record({
        namespace: input.namespace,
        workspaceUserId: input.workspaceUserId,
        sessionId: input.sessionId ?? input.sourceTaskId ?? 'handoff-reject',
        sourceTaskId: input.sourceTaskId ?? null,
        workdir: repoKey,
        target: 'memory',
        title: memory.name,
        description: memory.description,
        targetLabel: input.kind === 'handoff_reject' ? 'auto:reject' : 'auto:chat',
        createdMemoryId: memory.id
    })

    input.publish?.({
        type: 'assistant-memory-updated',
        namespace: input.namespace,
        workspaceUserId: input.workspaceUserId,
        memoryId: memory.id
    })

    return {
        outcome: 'created',
        memory,
        summary: {
            id: memory.id,
            name: memory.name,
            description: memory.description,
            scope: 'repo'
        },
        signals
    }
}
