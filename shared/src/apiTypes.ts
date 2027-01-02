import { z } from 'zod'
import {
    AttachmentMetadataSchema,
    WorktreeMetadataSchema,
    CodexCollaborationModeSchema,
    CopilotAgentModeSchema,
    DecryptedMessageSchema,
    MachineSchema,
    PermissionModeSchema,
    SessionSchema
} from './schemas'
import { AgentFlavorSchema } from './modes'
import { TaskColumnSchema, TaskHandoffCheckSchema, TaskHandoffEvidenceSchema, TaskIsolationSchema, TaskKindSchema, TaskQueueReasonSchema, TaskSpawnConfigSchema } from './task'
import type { Task, TaskHandoff, TaskPullRequest, TaskRun, TaskSummary } from './task'
import { WORKSPACE_USER_MAX_PATHS, WORKSPACE_USER_NAME_MAX_LENGTH, normalizeWorkspacePath } from './workspaceUser'
import { GOAL_LEAD_FLAVORS, TaskGoalGrantLevelSchema } from './taskGoal'
import type { AuthUserRole } from './auth'
import type { WorkspaceUser } from './workspaceUser'
import type {
    DecryptedMessage,
    Machine,
    Session
} from './schemas'
import type { SessionSummary } from './sessionSummary'

export const CreateOrLoadMachineRequestSchema = z.object({
    id: z.string().min(1),
    metadata: z.unknown(),
    runnerState: z.unknown().nullable().optional()
})

export type CreateOrLoadMachineRequest = z.infer<typeof CreateOrLoadMachineRequestSchema>

export const CreateOrLoadSessionRequestSchema = z.object({
    id: z.string().uuid().optional(),
    tag: z.string().min(1),
    metadata: z.unknown(),
    agentState: z.unknown().nullable().optional(),
    model: z.string().optional(),
    modelReasoningEffort: z.string().optional(),
    effort: z.string().optional(),
    machine: CreateOrLoadMachineRequestSchema.optional()
})

export type CreateOrLoadSessionRequest = z.infer<typeof CreateOrLoadSessionRequestSchema>

export const CliMessagesResponseSchema = z.object({
    messages: z.array(z.object({
        id: z.string(),
        seq: z.number(),
        createdAt: z.number(),
        localId: z.string().nullable().optional(),
        content: z.unknown()
    }))
})

export type CliMessagesResponse = z.infer<typeof CliMessagesResponseSchema>

export const CreateSessionResponseSchema = z.object({
    session: SessionSchema,
    /** Hub opt-in for AGENT_NOTIFY_SUMMARY prompt injection (default off when omitted). */
    sessionSummaryContract: z.boolean().optional()
})

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>

export const HubSettingsResponseSchema = z.object({
    sessionSummaryContract: z.boolean(),
    /** Show compact AGENT_NOTIFY_SUMMARY in chat (default off / hide). */
    sessionSummaryInChat: z.boolean()
})

export type HubSettingsResponse = z.infer<typeof HubSettingsResponseSchema>

export const UpdateHubSettingsRequestSchema = z
    .object({
        sessionSummaryContract: z.boolean().optional(),
        sessionSummaryInChat: z.boolean().optional()
    })
    .refine(
        (data) => data.sessionSummaryContract !== undefined || data.sessionSummaryInChat !== undefined,
        { message: 'At least one hub setting field is required' }
    )

export type UpdateHubSettingsRequest = z.infer<typeof UpdateHubSettingsRequestSchema>

export const CreateMachineResponseSchema = z.object({
    machine: MachineSchema
})

export type CreateMachineResponse = z.infer<typeof CreateMachineResponseSchema>

export const GetSessionResponseSchema = CreateSessionResponseSchema
export type GetSessionResponse = CreateSessionResponse

export const ClearOpencodeSessionResponseSchema = z.object({
    ok: z.literal(true),
    sessionId: z.string()
})
export type ClearOpencodeSessionResponse = z.infer<typeof ClearOpencodeSessionResponseSchema>

export const ClearOpencodeSessionCallbackRequestSchema = z.object({
    replacementSessionId: z.string()
})
export type ClearOpencodeSessionCallbackRequest = z.infer<typeof ClearOpencodeSessionCallbackRequestSchema>

export type AuthResponse = {
    token: string
    user: {
        id: number | string
        username?: string
        name?: string
        firstName?: string
        lastName?: string
        role?: AuthUserRole
        pilot?: boolean
        namespace?: string
        workspaceUserId?: string
        mustChangePassword?: boolean
    }
}

export type SessionsResponse = { sessions: SessionSummary[] }
export type SessionResponse = { session: Session; archivedTaskId?: string | null }
export type MessagesResponse = {
    messages: DecryptedMessage[]
    page: {
        direction: 'latest' | 'before' | 'after'
        limit: number
        epoch: number
        reset: boolean
        nextBeforeSeq: number | null
        nextBeforeAt: number | null
        nextAfterSeq: number | null
        nextAfterAt: number | null
        snapshotHeadSeq: number | null
        snapshotHeadAt: number | null
        hasMore: boolean
    }
}

/** One person-written message of a session, for jumping to any turn. */
export type UserTurn = {
    id: string
    seq: number
    /** Position key: invokedAt ?? createdAt, the same order pages use. */
    at: number
    text: string
}

export type UserTurnsResponse = { turns: UserTurn[] }

/** A machine that dropped off, for the console's alerts. */
export type OfflineMachine = { id: string; name: string; lastSeenAt: number }

export function toOfflineMachine(machine: Machine): OfflineMachine {
    return {
        id: machine.id,
        name: machine.metadata?.displayName?.trim() || machine.metadata?.host?.trim() || machine.id,
        lastSeenAt: machine.activeAt
    }
}

export type MachinesResponse = {
    machines: Machine[]
    /** Seen within the last week, not connected now. */
    offline?: OfflineMachine[]
}

export type SpawnResponse =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string }

export const SessionPermissionModeRequestSchema = z.object({
    mode: PermissionModeSchema
})

export type SessionPermissionModeRequest = z.infer<typeof SessionPermissionModeRequestSchema>

export const ResumeSessionRequestSchema = z.object({
    permissionMode: PermissionModeSchema.optional()
})

export type ResumeSessionRequest = z.infer<typeof ResumeSessionRequestSchema>

export const ReopenSessionResponseSchema = z.object({
    ok: z.literal(true),
    sessionId: z.string(),
    resumed: z.boolean(),
    cursorSessionProtocol: z.enum(['acp', 'stream-json']).optional()
})

export type ReopenSessionResponse = z.infer<typeof ReopenSessionResponseSchema>

export const ReopenSessionMissingMetadataResponseSchema = z.object({
    error: z.string(),
    missing: z.array(z.string()).nonempty()
})

export type ReopenSessionMissingMetadataResponse = z.infer<typeof ReopenSessionMissingMetadataResponseSchema>

export const CursorChatStoreStatusSchema = z.object({
    onDisk: z.boolean(),
    store: z.enum(['legacy', 'acp']).nullable()
})

export type CursorChatStoreStatus = z.infer<typeof CursorChatStoreStatusSchema>

export const CodexImportedMessageSchema = z.union([
    z.object({
        role: z.literal('user'),
        content: z.object({ type: z.literal('text'), text: z.string() }),
        meta: z.object({ sentFrom: z.literal('cli') })
    }),
    z.object({
        role: z.literal('agent'),
        content: z.object({ type: z.literal('codex'), data: z.unknown() }),
        meta: z.object({ sentFrom: z.literal('cli') })
    }),
    z.object({
        role: z.literal('agent'),
        content: z.object({ type: z.literal('event'), data: z.unknown() }),
        meta: z.object({ sentFrom: z.literal('cli') })
    })
])

export const CodexLocalSessionSummarySchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    originator: z.string().nullable().optional(),
    cliVersion: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    threadSource: z.string().nullable().optional(),
    forkedFromId: z.string().nullable().optional()
})

export const CodexLocalSessionWithMessagesSchema = CodexLocalSessionSummarySchema.extend({
    messages: z.array(CodexImportedMessageSchema)
})

export const ListCodexSessionsRpcRequestSchema = z.object({
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).optional(),
    /**
     * The adopting workspace user's directories: list only sessions run under
     * one of them, or in a worktree of a repo under one. Absent lists every
     * session under the machine's workspace roots; empty lists none.
     */
    userRoots: z.array(z.string()).optional()
})

export const ListCodexSessionsRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), sessions: z.array(z.union([CodexLocalSessionWithMessagesSchema, CodexLocalSessionSummarySchema])) }),
    z.object({ success: z.literal(false), error: z.string() })
])

export const ArchiveCodexSessionRpcRequestSchema = z.object({ sessionId: z.string().min(1) })
export const ArchiveCodexSessionRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), archivedPath: z.string() }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type ListCodexSessionsRpcRequest = z.infer<typeof ListCodexSessionsRpcRequestSchema>
export type ListCodexSessionsRpcResponse = z.infer<typeof ListCodexSessionsRpcResponseSchema>
export type ArchiveCodexSessionRpcRequest = z.infer<typeof ArchiveCodexSessionRpcRequestSchema>
export type ArchiveCodexSessionRpcResponse = z.infer<typeof ArchiveCodexSessionRpcResponseSchema>

export const PiImportedMessageContentSchema = CodexImportedMessageSchema

export const PiImportedMessageSchema = z.object({
    localId: z.string().min(1),
    entryId: z.string().min(1),
    parentEntryId: z.string().nullable().optional(),
    createdAt: z.number(),
    content: PiImportedMessageContentSchema
})

export const PiLocalSessionSummarySchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    model: z.string().nullable().optional(),
    thinkingLevel: z.string().nullable().optional(),
    leafEntryId: z.string().nullable().optional(),
    messageCount: z.number().int().nonnegative()
})

export const PiLocalSessionWithMessagesSchema = PiLocalSessionSummarySchema.extend({
    messages: z.array(PiImportedMessageSchema),
    activeEntryIds: z.array(z.string().min(1))
})

export const ListPiSessionsRpcRequestSchema = z.object({
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).optional()
})

export const ListPiSessionsRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), sessions: z.array(z.union([PiLocalSessionWithMessagesSchema, PiLocalSessionSummarySchema])) }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type PiImportedMessageContent = z.infer<typeof PiImportedMessageContentSchema>
export type PiImportedMessage = z.infer<typeof PiImportedMessageSchema>
export type PiLocalSessionSummary = z.infer<typeof PiLocalSessionSummarySchema>
export type PiLocalSessionWithMessages = z.infer<typeof PiLocalSessionWithMessagesSchema>
export type ListPiSessionsRpcRequest = z.infer<typeof ListPiSessionsRpcRequestSchema>
export type ListPiSessionsRpcResponse = z.infer<typeof ListPiSessionsRpcResponseSchema>

/**
 * A Claude Code session someone started with the bare `claude` CLI, before
 * HAPI ever saw it. Unlike Codex and Pi — whose transcripts have to be
 * translated into a HAPI-shaped message here — Claude's own JSONL rows are
 * already what the CLI forwards live (`sendClaudeSessionMessage`), so an
 * imported message carries the raw row under `output` and the web chat
 * pipeline needs no import-specific branch.
 */
export const ClaudeImportedMessageContentSchema = z.union([
    z.object({
        role: z.literal('user'),
        content: z.object({ type: z.literal('text'), text: z.string() }),
        meta: z.object({ sentFrom: z.literal('cli') })
    }),
    z.object({
        role: z.literal('agent'),
        content: z.object({ type: z.literal('output'), data: z.unknown() }),
        meta: z.object({ sentFrom: z.literal('cli') })
    })
])

export const ClaudeImportedMessageSchema = z.object({
    /** `claude:<sessionId>:<row uuid>` — the idempotency key for re-imports. */
    localId: z.string().min(1),
    createdAt: z.number(),
    content: ClaudeImportedMessageContentSchema
})

/**
 * A running `claude` process tied to one session, and what ties it.
 *
 * Carried to the picker as evidence: "still running" with no reason reads as
 * a bug when the operator believes they closed the session, and the reason
 * (a terminal left open, another dugong's agent) is usually what they need.
 */
export const ClaudeSessionHolderSchema = z.object({
    pid: z.number().int().positive(),
    /**
     * Whether this is the session the process is writing now.
     *
     * True when Claude's own per-process record names it, or when the process
     * holds the session's scratch directory and left no record to say
     * otherwise. False when the process only still holds the scratch
     * directory of a session it has since left with `/resume` or `/clear`.
     */
    current: z.boolean(),
    /** Claude's `entrypoint`: `cli` from a terminal, `sdk-ts` when a program drives it. */
    entrypoint: z.string().nullable(),
    /** What started the process: a dugong/hapi binary's name, `terminal`, or unknown. */
    launcher: z.string().nullable(),
    /** Claude's own `status` for the process (`idle`, `busy`, …). */
    status: z.string().nullable(),
    /** When the process last updated its record. */
    statusAt: z.number().nullable()
})

export const ClaudeLocalSessionSummarySchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    file: z.string().min(1),
    modifiedAt: z.number(),
    /**
     * Visible messages in the transcript. Only counted when the listing read
     * the whole file: a summary reads the head and tail of a long transcript,
     * and counting would mean reading the rest — hundreds of megabytes on a
     * machine with a long history.
     */
    messageCount: z.number().int().nonnegative().optional(),
    /** Transcript size in bytes; what the picker shows when it has no count. */
    size: z.number().int().nonnegative().optional(),
    /**
     * Whether a running `claude` is writing this session now: some holder
     * has `current` set.
     *
     * Decided on the machine that owns the file, because only there can the
     * question be answered properly. Absent when that machine could not tell
     * (an older runner, or a platform without a process table to read), and
     * the hub falls back to judging by how recently the file was written.
     */
    live: z.boolean().optional(),
    /** Every process tied to the session; absent when none is. */
    holders: z.array(ClaudeSessionHolderSchema).optional()
})

/** A resume point inside one transcript: a byte offset at a line boundary,
 *  plus how many rows came before it, which keeps fallback row ids stable. */
export const ClaudeTranscriptCursorSchema = z.object({
    byteOffset: z.number().int().nonnegative(),
    eventIndex: z.number().int().nonnegative()
})

export const ClaudeLocalSessionWithMessagesSchema = ClaudeLocalSessionSummarySchema.extend({
    messages: z.array(ClaudeImportedMessageSchema),
    /**
     * Where the working directory came from, when it is a git worktree.
     *
     * Carried on the import shape only. Workspace ownership is decided by
     * path, and a worktree checkout sits beside its repo rather than inside
     * it, so without this an adopted worktree session matches nobody's claim
     * and vanishes from every filtered view. The listing shape leaves it out:
     * nothing on screen needs it, and it would be read per row.
     */
    worktree: WorktreeMetadataSchema.optional(),
    /**
     * Where the next page of `messages` starts; absent on the last page.
     *
     * A long transcript does not fit in one socket frame (the hub drops a
     * machine whose packet passes its buffer limit, and the reply dies with
     * the connection), so the hub pulls history a page at a time.
     */
    nextCursor: ClaudeTranscriptCursorSchema.optional()
})

export const ListClaudeSessionsRpcRequestSchema = z.object({
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).optional(),
    /** With exactly one session id: continue that transcript from here. */
    cursor: ClaudeTranscriptCursorSchema.optional(),
    /**
     * The adopting workspace user's directories: list only sessions run under
     * one of them, or in a worktree of a repo under one. Absent lists every
     * session under the machine's workspace roots; empty lists none.
     */
    userRoots: z.array(z.string()).optional()
})

export const ListClaudeSessionsRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), sessions: z.array(z.union([ClaudeLocalSessionWithMessagesSchema, ClaudeLocalSessionSummarySchema])) }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type ClaudeImportedMessageContent = z.infer<typeof ClaudeImportedMessageContentSchema>
export type ClaudeImportedMessage = z.infer<typeof ClaudeImportedMessageSchema>
export type ClaudeSessionHolder = z.infer<typeof ClaudeSessionHolderSchema>
export type ClaudeLocalSessionSummary = z.infer<typeof ClaudeLocalSessionSummarySchema>
export type ClaudeLocalSessionWithMessages = z.infer<typeof ClaudeLocalSessionWithMessagesSchema>
export type ListClaudeSessionsRpcRequest = z.infer<typeof ListClaudeSessionsRpcRequestSchema>
export type ClaudeTranscriptCursor = z.infer<typeof ClaudeTranscriptCursorSchema>
export type ListClaudeSessionsRpcResponse = z.infer<typeof ListClaudeSessionsRpcResponseSchema>

/**
 * One row of an Antigravity (agy) conversation, as the import writes it.
 *
 * agy keeps each conversation as protobuf rows in a SQLite file, with no
 * transcript format of its own to forward, so the rows are translated into
 * the generic agent payloads (`message`, `tool-call`, `tool-call-result`)
 * the web renders for any flavor. `localId` is `agy:<conversation>:<step>…`,
 * the idempotency key for re-imports.
 */
export const AgyImportedMessageSchema = z.object({
    localId: z.string().min(1),
    createdAt: z.number(),
    content: z.union([
        z.object({
            role: z.literal('user'),
            content: z.object({ type: z.literal('text'), text: z.string() }),
            meta: z.object({ sentFrom: z.literal('cli') })
        }),
        z.object({
            role: z.literal('agent'),
            content: z.object({ type: z.literal('codex'), data: z.unknown() }),
            meta: z.object({ sentFrom: z.literal('cli') })
        }),
        /** The notice heading imported history (what it leaves out). */
        z.object({
            role: z.literal('agent'),
            content: z.object({ type: z.literal('event'), data: z.unknown() }),
            meta: z.object({ sentFrom: z.literal('cli') })
        })
    ])
})

export const AgyLocalSessionSummarySchema = z.object({
    /** agy's conversation id; what `--conversation` / ACP `session/load` resumes. */
    id: z.string().min(1),
    title: z.string(),
    lastUserMessage: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    /** The conversation's SQLite file. */
    file: z.string().min(1),
    modifiedAt: z.number(),
    size: z.number().int().nonnegative().optional(),
    /** A running agy holds this conversation's presence lock. Absent when the
     *  machine could not tell (no process table). */
    live: z.boolean().optional(),
    holders: z.array(ClaudeSessionHolderSchema).optional()
})

/** The next step index to read; steps are agy's own row numbers. */
export const AgyTranscriptCursorSchema = z.object({
    stepIndex: z.number().int().nonnegative()
})

export const AgyLocalSessionWithMessagesSchema = AgyLocalSessionSummarySchema.extend({
    messages: z.array(AgyImportedMessageSchema),
    worktree: WorktreeMetadataSchema.optional(),
    /** Where the next page starts; absent on the last page. */
    nextCursor: AgyTranscriptCursorSchema.optional()
})

export const ListAgySessionsRpcRequestSchema = z.object({
    cwd: z.string().nullable().optional(),
    sessionIds: z.array(z.string().min(1)).optional(),
    /** With exactly one session id: continue that conversation from here. */
    cursor: AgyTranscriptCursorSchema.optional(),
    /** Same meaning as for Claude: absent lists everything under the
     *  workspace roots, empty lists nothing. */
    userRoots: z.array(z.string()).optional()
})

export const ListAgySessionsRpcResponseSchema = z.union([
    z.object({ success: z.literal(true), sessions: z.array(z.union([AgyLocalSessionWithMessagesSchema, AgyLocalSessionSummarySchema])) }),
    z.object({ success: z.literal(false), error: z.string() })
])

export type AgyImportedMessage = z.infer<typeof AgyImportedMessageSchema>
export type AgyLocalSessionSummary = z.infer<typeof AgyLocalSessionSummarySchema>
export type AgyLocalSessionWithMessages = z.infer<typeof AgyLocalSessionWithMessagesSchema>
export type AgyTranscriptCursor = z.infer<typeof AgyTranscriptCursorSchema>
export type ListAgySessionsRpcRequest = z.infer<typeof ListAgySessionsRpcRequestSchema>
export type ListAgySessionsRpcResponse = z.infer<typeof ListAgySessionsRpcResponseSchema>

export const SessionCollaborationModeRequestSchema = z.object({
    mode: CodexCollaborationModeSchema
})

export type SessionCollaborationModeRequest = z.infer<typeof SessionCollaborationModeRequestSchema>

export const SessionCopilotAgentModeRequestSchema = z.object({
    mode: CopilotAgentModeSchema
})

export type SessionCopilotAgentModeRequest = z.infer<typeof SessionCopilotAgentModeRequestSchema>

export const SessionModelRequestSchema = z.object({
    model: z.union([
        z.string().trim().min(1),
        z.object({
            provider: z.string().trim().min(1),
            modelId: z.string().trim().min(1),
        }),
    ]).nullable()
})

export type SessionModelRequest = z.infer<typeof SessionModelRequestSchema>

export const SessionModelReasoningEffortRequestSchema = z.object({
    modelReasoningEffort: z.string().trim().min(1).nullable()
})

export type SessionModelReasoningEffortRequest = z.infer<typeof SessionModelReasoningEffortRequestSchema>

export const SessionEffortRequestSchema = z.object({
    effort: z.string().trim().min(1).nullable()
})

export type SessionEffortRequest = z.infer<typeof SessionEffortRequestSchema>

// Fast mode is an explicit two-way choice. `'standard'` (not `null`) is the
// stored sentinel for an explicit Fast-off so it stays distinct from
// "untouched" and survives restart/resume. Reject anything else so stray tier
// strings are never forwarded to the Codex app-server.
export const SessionServiceTierRequestSchema = z.object({
    serviceTier: z.enum(['fast', 'standard'])
})

export type SessionServiceTierRequest = z.infer<typeof SessionServiceTierRequestSchema>

export const RenameSessionRequestSchema = z.object({
    name: z.string().min(1).max(255)
})

export type RenameSessionRequest = z.infer<typeof RenameSessionRequestSchema>

export const UpdateSessionSummaryRequestSchema = z.object({
    text: z.string().trim().min(1).max(255)
})

export type UpdateSessionSummaryRequest = z.infer<typeof UpdateSessionSummaryRequestSchema>

export const SessionTitleSuggestionResponseSchema = z.object({
    title: z.string().min(1).max(255)
})

export type SessionTitleSuggestionResponse = z.infer<typeof SessionTitleSuggestionResponseSchema>

export const SetSessionPinnedRequestSchema = z.object({
    mode: z.enum(['none', 'project', 'global'])
})

export type SetSessionPinnedRequest = z.infer<typeof SetSessionPinnedRequestSchema>
export type SessionPinMode = SetSessionPinnedRequest['mode']

/**
 * An empty string clears the custom name, so unlike session rename there is no
 * `min(1)`: the machine falls back to its hostname. The length ceiling is
 * enforced after trimming, so it is not expressed here.
 */
export const RenameMachineRequestSchema = z.object({
    displayName: z.string()
})

export type RenameMachineRequest = z.infer<typeof RenameMachineRequestSchema>

export const MACHINE_DISPLAY_NAME_MAX_LENGTH = 64


/**
 * Scratchlist v2 (tiann/hapi#893) per-entry caps.
 *
 * `MAX_ENTRIES` (200) is a per-session ceiling: refuses to create entry
 * 201 on the hub. Mirrors `SCRATCHLIST_MAX_ENTRIES` in
 * `web/src/lib/scratchlist.ts` so the hub and web agree on the limit -
 * the web side has UX for the cap (disabled add button + atCap hint),
 * the hub side enforces it as a server-side guard against malicious /
 * runaway clients writing arbitrary amounts.
 *
 * `MAX_TEXT_LENGTH` (10_000) is the per-entry text cap. Mirrors
 * `SCRATCHLIST_MAX_TEXT_LENGTH`. The web side truncates rather than
 * rejects; the hub-side schema allows up to this length and rejects
 * anything longer with 400.
 */
export const SCRATCHLIST_MAX_ENTRIES = 200
export const SCRATCHLIST_MAX_TEXT_LENGTH = 10_000
/**
 * Hard cap on client-supplied entry id length. The id is persisted as
 * part of the SQLite primary key, so without a bound an authenticated
 * client could grow the table and its index with arbitrarily large
 * keys. 128 chars comfortably fits a UUID (36) plus any prefix scheme
 * we might layer on later.
 */
export const SCRATCHLIST_MAX_ENTRY_ID_LENGTH = 128

import { ScratchlistAttachmentsArraySchema } from './scratchlistAttachments'

export const ScratchlistEntryCreateRequestSchema = z.object({
    /**
     * Optional client-supplied entry id. Lets the web client preserve its
     * pre-v2 localStorage entry ids during migration so the optimistic-
     * update path doesn't have to re-key entries already in the React
     * tree. New entries created post-v2 can omit this and let the hub
     * generate one.
     */
    entryId: z.string().min(1).max(SCRATCHLIST_MAX_ENTRY_ID_LENGTH).optional(),
    text: z.string().max(SCRATCHLIST_MAX_TEXT_LENGTH).default(''),
    attachments: ScratchlistAttachmentsArraySchema.optional().default([]),
    /**
     * Optional client-supplied createdAt. Used by the migration path to
     * preserve the original timestamps from localStorage. New entries
     * omit this and let the hub stamp `Date.now()`.
     */
    createdAt: z.number().int().nonnegative().optional()
}).refine(
    (data) => data.text.trim().length > 0 || data.attachments.length > 0,
    { message: 'Scratchlist entry requires text or attachments', path: ['text'] }
)

export type ScratchlistEntryCreateRequest = z.infer<typeof ScratchlistEntryCreateRequestSchema>

export const ScratchlistEntryUpdateRequestSchema = z.object({
    text: z.string().max(SCRATCHLIST_MAX_TEXT_LENGTH).optional(),
    attachments: ScratchlistAttachmentsArraySchema.optional(),
}).refine(
    (data) => data.text !== undefined || data.attachments !== undefined,
    { message: 'Update requires text and/or attachments', path: ['text'] }
).refine(
    (data) => {
        // Attachments-only patch may clear the list (`[]`) while keeping text.
        if (data.text === undefined && data.attachments !== undefined) {
            return true
        }
        if (data.text !== undefined && data.attachments === undefined) {
            return data.text.trim().length > 0
        }
        if (data.text !== undefined && data.attachments !== undefined) {
            return data.text.trim().length > 0 || data.attachments.length > 0
        }
        return true
    },
    { message: 'Scratchlist entry requires non-empty text or attachments', path: ['text'] }
)

export type ScratchlistEntryUpdateRequest = z.infer<typeof ScratchlistEntryUpdateRequestSchema>

/** Per-session legacy stream-json → ACP migrator request. See tiann/hapi#824. */
export const CursorMigrateToAcpRequestSchema = z.object({
    /** Skip removing the legacy ~/.cursor/chats source store.db even after verify passes. */
    keepSource: z.boolean().optional(),
    /** Allow migrating a session whose lifecycleState === 'running' by archiving it first. */
    forceArchiveRunning: z.boolean().optional(),
    /** Skip the verify-by-prompt step (session/load alone is run). */
    skipVerify: z.boolean().optional()
})

export type CursorMigrateToAcpRequest = z.infer<typeof CursorMigrateToAcpRequestSchema>

export type CursorMigrateOutcome =
    | { ok: true; sessionId: string; acpSessionId: string; replayNotifications: number; durationMs: number; lastUsedModelPreserved: string | null; sourceRemoved: boolean }
    | { ok: false; sessionId: string; reason: CursorMigrateRefusalReason; message: string; durationMs: number }

export type CursorMigrateRefusalReason =
    | 'not_cursor_session'
    | 'already_acp'
    | 'running_refused'
    | 'no_cursor_session_id'
    | 'no_legacy_store_on_disk'
    | 'target_already_exists'
    | 'verify_load_failed'
    | 'verify_prompt_failed'
    | 'metadata_write_failed'
    | 'archive_failed'
    | 'lock_release_timeout'
    | 'acp_transport_active'
    | 'session_resumed_during_migrate'
    | 'legacy_store_modified_during_migrate'
    | 'cross_host_session'
    | 'ambiguous_legacy_store'
    | 'size_mismatch'
    | 'internal_error'

export const LEGACY_SINGLE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024
export const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024
export const MAX_CONFIGURABLE_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024
export const UPLOAD_CHUNK_MAX_BYTES = 8 * 1024 * 1024
export const DEFAULT_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024

export function resolveMaxUploadBytes(raw?: string | undefined): number {
    const trimmed = raw?.trim()
    if (!trimmed || !/^\d+$/.test(trimmed)) {
        return DEFAULT_MAX_UPLOAD_BYTES
    }
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return DEFAULT_MAX_UPLOAD_BYTES
    }
    return Math.min(parsed, MAX_CONFIGURABLE_UPLOAD_BYTES)
}

export const UploadErrorCodeSchema = z.enum([
    'upload_too_large',
    'upload_chunk_too_large',
    'upload_not_found',
    'upload_conflict',
    'upload_invalid_chunk',
    'upload_size_mismatch',
    'upload_incomplete'
])

export type UploadErrorCode = z.infer<typeof UploadErrorCodeSchema>

export const UploadFileRequestSchema = z.object({
    filename: z.string().min(1).max(255),
    content: z.string().min(1),
    mimeType: z.string().min(1).max(255)
})

export type UploadFileRequest = z.infer<typeof UploadFileRequestSchema>

export const InitChunkedUploadRequestSchema = z.object({
    filename: z.string().min(1).max(255),
    size: z.number().int().min(0),
    mimeType: z.string().min(1).max(255)
})

export type InitChunkedUploadRequest = z.infer<typeof InitChunkedUploadRequestSchema>

export const DeleteUploadRequestSchema = z.object({
    path: z.string().min(1)
})

export type DeleteUploadRequest = z.infer<typeof DeleteUploadRequestSchema>

export const MessagesQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    beforeSeq: z.coerce.number().int().min(1).optional(),
    beforeAt: z.coerce.number().int().min(0).optional(),
    afterSeq: z.coerce.number().int().min(1).optional(),
    afterAt: z.coerce.number().int().min(0).optional(),
    untilSeq: z.coerce.number().int().min(1).optional(),
    untilAt: z.coerce.number().int().min(0).optional(),
    epoch: z.coerce.number().int().min(0).optional(),
})
    .refine((data) => (data.beforeAt === undefined) === (data.beforeSeq === undefined), {
        message: 'beforeAt and beforeSeq must be provided together',
        path: ['beforeAt'],
    })
    .refine((data) => (data.afterAt === undefined) === (data.afterSeq === undefined), {
        message: 'afterAt and afterSeq must be provided together',
        path: ['afterAt'],
    })
    .refine((data) => (data.untilAt === undefined) === (data.untilSeq === undefined), {
        message: 'untilAt and untilSeq must be provided together',
        path: ['untilAt'],
    })
    .refine((data) => data.beforeAt === undefined || data.afterAt === undefined, {
        message: 'before and after cursors are mutually exclusive',
        path: ['afterAt'],
    })
    .refine((data) => data.untilAt === undefined || data.afterAt !== undefined, {
        message: 'until cursor requires an after cursor',
        path: ['untilAt'],
    })
    .refine((data) => data.epoch === undefined || data.afterAt !== undefined, {
        message: 'epoch requires an after cursor',
        path: ['epoch'],
    })

export type MessagesQuery = z.infer<typeof MessagesQuerySchema>

export const MessageDeliveryModeSchema = z.enum(['queue', 'steer'])
export type MessageDeliveryMode = z.infer<typeof MessageDeliveryModeSchema>

export const SendMessageRequestSchema = z.object({
    text: z.string(),
    localId: z.string().min(1).optional(),
    attachments: z.array(AttachmentMetadataSchema).optional(),
    scheduledAt: z.number().int().positive().nullable().optional(),
    deliveryMode: MessageDeliveryModeSchema.optional()
}).refine(
    (data) => data.scheduledAt == null || typeof data.localId === 'string',
    { message: 'scheduledAt requires localId', path: ['localId'] }
).refine(
    (data) => data.scheduledAt == null || data.scheduledAt <= Date.now() + 7 * 24 * 60 * 60 * 1000,
    { message: 'scheduledAt must be within 7 days from now', path: ['scheduledAt'] }
).refine(
    (data) => data.scheduledAt == null || !data.attachments?.length,
    { message: 'scheduled messages with attachments are not supported', path: ['attachments'] }
).refine(
    (data) => data.scheduledAt == null || data.deliveryMode !== 'steer',
    { message: 'scheduled messages cannot use steer delivery', path: ['deliveryMode'] }
)

export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>

export const ForkConversationRequestSchema = z.object({
    messageLocalId: z.string().min(1).optional()
})

export type ForkConversationRequest = z.infer<typeof ForkConversationRequestSchema>

export type ForkConversationResponse = {
    sessionId: string
}

export const SessionHandoffRequestSchema = z.object({
    agent: AgentFlavorSchema,
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).optional(),
    modelReasoningEffort: z.string().trim().min(1).optional(),
    permissionMode: PermissionModeSchema.optional(),
    instruction: z.string().max(16_000).optional(),
    machineId: z.string().trim().min(1).optional(),
    directory: z.string().trim().min(1).optional(),
    maxTranscriptChars: z.number().int().min(4_000).max(200_000).optional(),
    includeToolSummary: z.boolean().optional(),
    includeScratchlist: z.boolean().optional()
})

export type SessionHandoffRequest = z.infer<typeof SessionHandoffRequestSchema>

export type SessionHandoffResponse = {
    sessionId: string
    includedMessages: number
    totalMessages: number
    truncated: boolean
}

export const RewindConversationRequestSchema = z.object({
    messageLocalId: z.string().min(1)
})

export type RewindConversationRequest = z.infer<typeof RewindConversationRequestSchema>

export type RewindConversationResponse = {
    success: true
}

export const SideQuestionRequestSchema = z.object({
    question: z.string().trim().min(1).max(20_000)
})

export type SideQuestionRequest = z.infer<typeof SideQuestionRequestSchema>

/**
 * Hub → runner: answer /btw from a fork run by the runner, not the session
 * process. The runner is replaced on every deploy; a session process keeps
 * the code it started with, so a fix to /btw would otherwise only reach
 * sessions started after it.
 */
export const SideQuestionMachineRequestSchema = SideQuestionRequestSchema.extend({
    nativeSessionId: z.string().min(1),
    cwd: z.string().min(1),
    model: z.string().min(1).optional()
})

export type SideQuestionMachineRequest = z.infer<typeof SideQuestionMachineRequestSchema>

/**
 * Hub → runner: one prompt to a coding agent (`claude` or `agy`) with every
 * tool off and nothing saved, run in an empty temp directory. For text-in,
 * JSON-out jobs (bug report triage) whose input is untrusted: with no tools
 * there is nothing for the input to make the model do.
 */
export const ONE_SHOT_PROMPT_FLAVORS = ['claude', 'agy'] as const
export type OneShotPromptFlavor = typeof ONE_SHOT_PROMPT_FLAVORS[number]
export const OneShotPromptFlavorSchema = z.enum(ONE_SHOT_PROMPT_FLAVORS)

export const OneShotPromptRequestSchema = z.object({
    system: z.string().min(1).max(20_000),
    prompt: z.string().min(1).max(100_000),
    flavor: OneShotPromptFlavorSchema.optional(),
    model: z.string().min(1).max(100).optional()
})
export type OneShotPromptRequest = z.infer<typeof OneShotPromptRequestSchema>
export type OneShotPromptRpcResult = { text: string } | { error: string }

export type SideQuestionResponse = {
    answer: string
}

/** Why a /btw fork came back without an answer; the web shows a matching message. */
export type SideQuestionFailureCode = 'side_question_no_answer' | 'side_question_timeout'

/** CLI → hub RPC result for /btw. `side_question_outside_roots` comes only from a
 * runner that may not fork in that directory; the hub then asks the session itself. */
export type SideQuestionRpcResult =
    | SideQuestionResponse
    | { error: string; code: SideQuestionFailureCode | 'side_question_outside_roots' }

/** CLI → hub RPC result for native fork (before HAPI child binding). */
export type ForkConversationRpcResult = {
    nativeSessionId: string
    /** When true, hub must spawn with --fork-session (Claude). */
    forkSession?: boolean
}

export type RewindConversationRpcResult = {
    success: true
    /** Truncate HAPI transcript at/after this localId, then accept rehydrated history. */
    truncateFromLocalId: string
    messages?: Array<{
        content: unknown
        localId?: string | null
        createdAt?: number
        invokedAt?: number | null
    }>
} | {
    success: false
    error: string
    /** Native state is unchanged, cancelled, or was restored exactly. */
    outcome: 'rejected' | 'cancelled' | 'source_restored'
}

export const QueuedStateRequestSchema = z.object({
    localIds: z.array(z.string().min(1)).max(1000)
})

export type QueuedStateRequest = z.infer<typeof QueuedStateRequestSchema>

export type QueuedStateResponse = {
    queuedLocalIds: string[]
    indeterminateLocalIds?: string[]
    invokedLocalMessages: Array<{
        localId: string
        invokedAt: number
    }>
}

export const SpawnSessionRequestSchema = z.object({
    directory: z.string().min(1),
    agent: AgentFlavorSchema.optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    modelReasoningEffort: z.string().optional(),
    yolo: z.boolean().optional(),
    permissionMode: PermissionModeSchema.optional(),
    sessionType: z.enum(['simple', 'worktree']).optional(),
    worktreeName: z.string().optional(),
    /** Commit-ish the worktree branch starts from; ignored for `simple`. */
    worktreeBaseRef: z.string().optional(),
    serviceTier: z.enum(['fast', 'standard']).optional(),
    collaborationMode: CodexCollaborationModeSchema.optional(),
    copilotAgentMode: CopilotAgentModeSchema.optional(),
    startingMode: z.enum(['remote', 'pty']).optional()
})

export type SpawnSessionRequest = z.infer<typeof SpawnSessionRequestSchema>

export const MachineListDirectoryRequestSchema = z.object({
    path: z.string().min(1),
    includeHidden: z.boolean().optional()
})

export type MachineListDirectoryRequest = z.infer<typeof MachineListDirectoryRequestSchema>

export const MachineCreateDirectoryRequestSchema = z.object({
    path: z.string().min(1)
})

export type MachineCreateDirectoryRequest = z.infer<typeof MachineCreateDirectoryRequestSchema>

export const MachinePathsExistsRequestSchema = z.object({
    paths: z.array(z.string().min(1)).max(1000)
})

export type MachinePathsExistsRequest = z.infer<typeof MachinePathsExistsRequestSchema>

export const AgentQuotaStatusSchema = z.enum([
    'ok',
    'custom_provider',
    'unauthenticated',
    'unavailable',
    'error'
])
export type AgentQuotaStatus = z.infer<typeof AgentQuotaStatusSchema>

export const AgentQuotaBucketSchema = z.object({
    id: z.string(),
    label: z.string(),
    group: z.string().nullable().optional(),
    window: z.string().nullable().optional(),
    usedPercent: z.number().min(0).max(100),
    remainingPercent: z.number().min(0).max(100),
    resetsAt: z.number().nullable().optional()
})
export type AgentQuotaBucket = z.infer<typeof AgentQuotaBucketSchema>

/** Prepaid credits next to the plan; the web words them in the user's language. */
export const AgentQuotaCreditsSchema = z.object({
    unlimited: z.boolean().optional(),
    balance: z.number().nullable().optional(),
    /** Credit kind when the agent names one, e.g. agy's "G1". */
    unit: z.string().nullable().optional(),
    freeResets: z.number().nullable().optional()
})
export type AgentQuotaCredits = z.infer<typeof AgentQuotaCreditsSchema>

export const AgentQuotaAccountSchema = z.object({
    agent: AgentFlavorSchema,
    available: z.boolean(),
    status: AgentQuotaStatusSchema,
    accountLabel: z.string().nullable().optional(),
    planLabel: z.string().nullable().optional(),
    credits: AgentQuotaCreditsSchema.nullable().optional(),
    spendControlReached: z.boolean().optional(),
    buckets: z.array(AgentQuotaBucketSchema),
    note: z.string().nullable().optional(),
    /** The hub's last good reading, when this one failed. */
    lastKnown: z.object({ buckets: z.array(AgentQuotaBucketSchema), updatedAt: z.number() }).optional(),
    updatedAt: z.number()
})
export type AgentQuotaAccount = z.infer<typeof AgentQuotaAccountSchema>

export const AgentQuotasRequestSchema = z.object({
    refresh: z.boolean().optional()
})
export type AgentQuotasRequest = z.infer<typeof AgentQuotasRequestSchema>

export const AgentQuotasResponseSchema = z.object({
    accounts: z.array(AgentQuotaAccountSchema),
    fetchedAt: z.number()
})
export type AgentQuotasResponse = z.infer<typeof AgentQuotasResponseSchema>

export const UsageMachineQuotasEntrySchema = z.object({
    machineId: z.string(),
    machineName: z.string(),
    supported: z.boolean(),
    accounts: z.array(AgentQuotaAccountSchema),
    fetchedAt: z.number().nullable(),
    error: z.string().optional()
})
export type UsageMachineQuotasEntry = z.infer<typeof UsageMachineQuotasEntrySchema>

export const USAGE_MUTED_SIGN_IN_KEY_REGEX = /^[A-Za-z0-9._-]{1,128}:[A-Za-z0-9._-]{1,64}$/
export const USAGE_MUTED_SIGN_IN_MAX_KEYS = 200

export const UsageMutedSignInKeySchema = z
    .string()
    .min(3)
    .max(193)
    .regex(USAGE_MUTED_SIGN_IN_KEY_REGEX, 'Expected <machineId>:<agent>')

export const UpdateUsageMutedSignInsRequestSchema = z.object({
    keys: z.array(UsageMutedSignInKeySchema).min(1).max(USAGE_MUTED_SIGN_IN_MAX_KEYS),
    muted: z.boolean()
})
export type UpdateUsageMutedSignInsRequest = z.infer<typeof UpdateUsageMutedSignInsRequestSchema>

export const UsageMutedSignInsResponseSchema = z.object({
    mutedSignIns: z.array(UsageMutedSignInKeySchema)
})
export type UsageMutedSignInsResponse = z.infer<typeof UsageMutedSignInsResponseSchema>

export const UsageQuotasResponseSchema = z.object({
    machines: z.array(UsageMachineQuotasEntrySchema),
    mutedSignIns: z.array(z.string()),
    updatedAt: z.number()
})
export type UsageQuotasResponse = z.infer<typeof UsageQuotasResponseSchema>

export const AuthRequestSchema = z.union([
    z.object({ initData: z.string() }),
    z.object({ accessToken: z.string() }),
    z.object({ username: z.string().trim().min(1).max(60), password: z.string().min(1).max(200) })
])

export type AuthRequest = z.infer<typeof AuthRequestSchema>

export type CommandResponse = {
    success: boolean
    stdout?: string
    stderr?: string
    exitCode?: number
    error?: string
}

export type GitCommandResponse = CommandResponse

export type FileReadResponse = {
    success: boolean
    content?: string
    size?: number
    modified?: number
    error?: string
}

export type GeneratedImageResponse = {
    success: boolean
    content?: string
    mimeType?: string
    fileName?: string
    error?: string
}

export type UploadFileResponse = {
    success: boolean
    path?: string
    error?: string
    code?: string
}

export type InitChunkedUploadResponse = {
    success: boolean
    uploadId?: string
    chunkSize?: number
    maxUploadBytes?: number
    error?: string
    code?: string
}

export type UploadChunkResponse = {
    success: boolean
    receivedBytes?: number
    error?: string
    code?: string
}

export type AbortChunkedUploadResponse = {
    success: boolean
    error?: string
    code?: string
}

export type DeleteUploadResponse = {
    success: boolean
    error?: string
}

export type DirectoryEntry = {
    name: string
    type: 'file' | 'directory' | 'other'
    size?: number
    modified?: number
}

export type ListDirectoryResponse = {
    success: boolean
    entries?: DirectoryEntry[]
    error?: string
}

export type RpcListDirectoryResponse = ListDirectoryResponse

export type FileMetadataEntry = {
    path: string
    size?: number
    modified?: number
}

export type StatFilesResponse = {
    success: boolean
    entries?: FileMetadataEntry[]
    error?: string
}

export type MachineDirectoryEntry = DirectoryEntry & {
    isGitRepo?: boolean
}

export type MachineListDirectoryResponse = {
    success: boolean
    entries?: MachineDirectoryEntry[]
    error?: string
}

/** `path` is the directory as the machine resolved it, symlinks and all. */
export type MachineCreateDirectoryResponse = {
    success: boolean
    path?: string
    error?: string
}

export type PathExistsResponse = {
    exists: Record<string, boolean>
}

export type MachinePathsExistsResponse = PathExistsResponse

export type CodexModelSummary = {
    id: string
    displayName: string
    isDefault: boolean
    defaultReasoningEffort?: string | null
    defaultServiceTier?: string | null
    supportedReasoningEfforts?: string[]
    /** Service tier ids advertised for this model in the current auth/plan context (e.g. 'fast'). */
    serviceTiers?: string[]
}

export type CodexModelsResponse = {
    success: boolean
    models?: CodexModelSummary[]
    error?: string
}

export type ListCodexModelsResponse = CodexModelsResponse

/** One entry of Claude Code's own model list (its `initialize` reply). */
export type ClaudeModelSummary = {
    /** What `--model` takes: an alias (`opus`), `default`, or a full id. */
    value: string
    /** The id the value resolves to on this machine, e.g. `claude-opus-5-5`. */
    resolvedModel: string | null
    /** Claude Code's name for it, e.g. "Opus 5.5". */
    displayName: string
    /** Claude Code tucks it under its older versions (Opus 5, Sonnet 4.6, ...). */
    overflow?: boolean
}

export type ClaudeModelsResponse = {
    success: boolean
    models?: ClaudeModelSummary[]
    error?: string
}

export type OpencodeModelSummary = {
    modelId: string
    name?: string
}

export type OpencodeModelsResponse = {
    success: boolean
    availableModels?: OpencodeModelSummary[]
    /** CLI `agent --list-models` skus grouped under ACP wire bases for variant pickers. */
    cliModelSkus?: OpencodeModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListOpencodeModelsResponse = OpencodeModelsResponse

export type GrokModelSummary = {
    modelId: string
    name?: string
    reasoningEfforts?: GrokReasoningEffortOption[]
}

export type GrokReasoningEffortOption = {
    value: string
    name?: string
    isDefault?: boolean
}

export type GrokModelsResponse = {
    success: boolean
    availableModels?: GrokModelSummary[]
    currentModelId?: string | null
    autoPermissionModeSupported?: boolean
    error?: string
}
export type ListGrokModelsResponse = GrokModelsResponse

export type CopilotModelSummary = {
    modelId: string
    name?: string
}

export type CopilotModelsResponse = {
    success: boolean
    availableModels?: CopilotModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListCopilotModelsResponse = CopilotModelsResponse

export type GrokReasoningEffortResponse = {
    success: boolean
    options?: GrokReasoningEffortOption[]
    currentValue?: string | null
    error?: string
}

export type OpencodeReasoningEffortOption = {
    value: string
    name?: string
}

export type OpencodeReasoningEffortResponse = {
    success: boolean
    options?: OpencodeReasoningEffortOption[]
    currentValue?: string | null
    error?: string
}

export type AgyModelSummary = {
    modelId: string
    name?: string
}

export type AgyModelsResponse = {
    success: boolean
    availableModels?: AgyModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListAgyModelsResponse = AgyModelsResponse

export type CursorModelSummary = OpencodeModelSummary

export type CursorModelsResponse = OpencodeModelsResponse

export type ListCursorModelsResponse = CursorModelsResponse

/** Maps thinking levels to provider-specific values. null = unsupported. */
export type PiThinkingLevelMap = Partial<Record<string, string | null>>

export type PiModelSummary = {
    provider: string
    modelId: string
    name?: string
    contextWindow?: number
    /** Whether the model supports reasoning/thinking */
    reasoning?: boolean
    /** Maps Pi thinking levels to provider values; null = unsupported level */
    thinkingLevelMap?: PiThinkingLevelMap
}

export type PiModelsResponse = {
    success: boolean
    availableModels?: PiModelSummary[]
    currentModelId?: string | null
    error?: string
}

export type ListPiModelsResponse = PiModelsResponse

export type PiCommandSummary = {
    name: string
    description?: string
    source: 'extension' | 'prompt' | 'skill'
}

export type PiCommandsResponse = {
    success: boolean
    commands?: PiCommandSummary[]
    error?: string
}

export type SlashCommand = {
    name: string
    description?: string
    source: 'builtin' | 'user' | 'plugin' | 'project'
    content?: string
    pluginName?: string
}

export type SlashCommandsResponse = {
    success: boolean
    commands?: SlashCommand[]
    error?: string
}

export type SqliteStorageUsageResponse = {
    path: string
    databaseBytes: number
    walBytes: number
    shmBytes: number
    totalBytes: number
}

export type UsageSummaryBucket = {
    key: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
    totalTokens: number
    uncachedTokens: number
    requests: number
}

export type UsageSummaryResponse = {
    range: {
        from: number | null
        to: number | null
    }
    totals: {
        inputTokens: number
        outputTokens: number
        cacheReadTokens: number
        cacheCreationTokens: number
        totalTokens: number
        uncachedTokens: number
        requests: number
        sessions: number
    }
    daily: Array<UsageSummaryBucket & { key: string }>
    byAgent: UsageSummaryBucket[]
    byModel: UsageSummaryBucket[]
    updatedAt: number
}

/** Local days covered: the current 14 plus the 14 before them. */
export const INSIGHT_DAYS = 28

/**
 * One session's activity for the dispatch page's charts. The arrays hold one
 * value per local day, oldest first, `INSIGHT_DAYS` long, today last.
 */
export type SessionInsight = {
    sessionId: string
    taskId: string | null
    title: string | null
    /** The repo the work belongs to, not the worktree it ran in. */
    workdir: string
    agent: string
    model: string | null
    machineId: string | null
    machineName: string | null
    /** The workspace user whose directories it ran under. */
    ownerId: string | null
    /** The task's column, or null for a session without a task. */
    column: string | null
    archived: boolean
    lastActiveAt: number
    /** Minutes the agent was working. */
    work: number[]
    /** Minutes between the agent going quiet and a person answering. */
    wait: number[]
    tokens: number[]
    /** Messages people sent. */
    turns: number[]
    /** 1 when the task was waiting for a person at the end of that day. */
    waiting: number[]
    /** Messages people sent per local hour, over the last 7 and 14 days. */
    hours7: number[]
    hours14: number[]
}

export type DispatchInsightsResponse = {
    /** `YYYY-MM-DD`, aligned with the arrays above. */
    days: string[]
    sessions: SessionInsight[]
    /** The viewer may see everyone's usage; otherwise `sessions` is only theirs. */
    isAdmin: boolean
    updatedAt: number
}

// --- Tasks ------------------------------------------------------------

/**
 * Task create/update wire types.
 *
 * `spawn` is validated as a whole rather than field by field: it is replayed
 * verbatim on every run, so a half-valid config is worse than a rejected one.
 * `title` is optional on create - the hub derives it from the prompt with
 * `deriveTaskTitle` when omitted.
 */
export const CreateTaskRequestSchema = z.object({
    prompt: z.string().min(1).max(100_000),
    workdir: z.string().min(1),
    spawn: TaskSpawnConfigSchema,
    title: z.string().min(1).max(200).optional(),
    machineId: z.string().trim().optional().transform((value) => (value && value.length > 0 ? value : undefined)),
    column: TaskColumnSchema.optional(),
    isolation: TaskIsolationSchema.optional(),
    worktreeName: z.string().min(1).max(200).optional(),
    baseRef: z.string().min(1).max(200).optional(),
    /** Start the task as soon as it is created. Auto-selects an online machine when `machineId` is omitted. */
    start: z.boolean().optional()
})

export type CreateTaskRequest = z.input<typeof CreateTaskRequestSchema>

/**
 * Every field is optional, and `null` is a meaningful value for the nullable
 * ones (clear the machine, drop the pinned base ref). Omitted means "leave
 * alone" - the two are not interchangeable.
 */
export const UpdateTaskRequestSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    prompt: z.string().min(1).max(100_000).optional(),
    column: TaskColumnSchema.optional(),
    machineId: z.string().min(1).nullable().optional(),
    workdir: z.string().min(1).optional(),
    isolation: TaskIsolationSchema.optional(),
    worktreeName: z.string().min(1).max(200).nullable().optional(),
    baseRef: z.string().min(1).max(200).nullable().optional(),
    spawn: TaskSpawnConfigSchema.optional(),
    /** Switch between `task` and `conversation` lifecycle even while a run is live. */
    kind: TaskKindSchema.optional()
}).refine(
    (value) => Object.keys(value).length > 0,
    { message: 'At least one field must be supplied' }
)

export type UpdateTaskRequest = z.infer<typeof UpdateTaskRequestSchema>

/**
 * Turn a session dugong never spawned into a task.
 *
 * Only the session id is required: everything else the task needs (working
 * directory, machine, title) is already recorded on the session, and copying
 * it from there keeps the task and the conversation describing the same work.
 */
export const AdoptTaskRequestSchema = z.object({
    sessionId: z.string().min(1),
    title: z.string().min(1).max(200).optional(),
    column: TaskColumnSchema.optional(),
    /**
     * How the adopted conversation should run when the task is started. Without
     * it every adopted task resumes on `default`, and switching to `auto` from
     * the composer afterwards cannot bind until the turn already in flight ends.
     */
    permissionMode: PermissionModeSchema.optional(),
    /** Lifecycle mode for the adopted card (`task` or `conversation`). */
    kind: TaskKindSchema.optional()
})

export type AdoptTaskRequest = z.infer<typeof AdoptTaskRequestSchema>

export const MoveTaskRequestSchema = z.object({
    column: TaskColumnSchema
})

export type MoveTaskRequest = z.infer<typeof MoveTaskRequestSchema>

/**
 * Archiving is the last step of finishing a task, so both of its escape
 * hatches are explicit rather than implied.
 *
 * `force` skips the "only a task in Done can be archived" gate; `stopRun`
 * stops a still-live run first instead of refusing. Neither is a default:
 * archiving a task the operator has not finished with, or killing an agent
 * mid-turn, should take saying so.
 */
export const ArchiveTaskRequestSchema = z.object({
    force: z.boolean().optional(),
    stopRun: z.boolean().optional(),
    /**
     * Keep the checkout on disk. Archiving removes it by default to reclaim the
     * space -- the branch and every commit survive, so the work does not.
     */
    keepWorktree: z.boolean().optional(),
    /** Remove the checkout even with uncommitted work in it. */
    forceWorktree: z.boolean().optional()
})

export type ArchiveTaskRequest = z.infer<typeof ArchiveTaskRequestSchema>

export type TaskListResponse = {
    tasks: TaskSummary[]
    /** Live (non-archived) task count per state. */
    counts: Record<string, number>
}

export type TaskDetailResponse = {
    task: Task
    runs: TaskRun[]
}

export const HANDOFF_MAX_ASSET_BYTES = 5 * 1024 * 1024
export const HANDOFF_ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const

export const SubmitTaskHandoffAssetSchema = z.object({
    label: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(600).optional(),
    mimeType: z.enum(HANDOFF_ALLOWED_IMAGE_MIMES),
    /** Base64-encoded image bytes (<= 5 MiB decoded). */
    content: z.string().min(1)
})
export type SubmitTaskHandoffAsset = z.infer<typeof SubmitTaskHandoffAssetSchema>

export const SubmitTaskHandoffRequestSchema = z.object({
    sessionId: z.string().trim().min(1),
    headSha: z.string().trim().min(7).max(40).optional(),
    changes: z.array(z.string().trim().min(1).max(300)).min(1).max(20),
    checks: z.array(TaskHandoffCheckSchema).max(30).default([]),
    evidence: z.array(TaskHandoffEvidenceSchema).max(20).default([]),
    screenshots: z.array(SubmitTaskHandoffAssetSchema).max(8).optional()
})
export type SubmitTaskHandoffRequest = z.infer<typeof SubmitTaskHandoffRequestSchema>

export const AcceptTaskHandoffRequestSchema = z.object({
    /** Automatically retire session and archive ordinary completed tasks (defaults to true). */
    autoClose: z.boolean().optional()
})
export type AcceptTaskHandoffRequest = z.infer<typeof AcceptTaskHandoffRequestSchema>

export const RejectTaskHandoffRequestSchema = z.object({
    reason: z.string().trim().min(1).max(4000)
})
export type RejectTaskHandoffRequest = z.infer<typeof RejectTaskHandoffRequestSchema>

export const MergeTaskPullRequestSchema = z.object({
    method: z.enum(['squash', 'merge', 'rebase']).optional(),
    deploy: z.boolean().optional(),
    /** Automatically retire session and archive ordinary completed tasks (defaults to true). */
    autoClose: z.boolean().optional()
})
export type MergeTaskPullRequest = z.infer<typeof MergeTaskPullRequestSchema>

export type TaskAutoArchiveSkipped = {
    reason: 'dirty'
    changedFiles: number
}

export type AcceptTaskHandoffResponse = {
    task: Task
    handoff: TaskHandoff | null
    autoArchived: boolean
    archiveSkipped?: TaskAutoArchiveSkipped
}

export type MergeTaskPullRequestResponse = {
    task: Task
    pullRequest: TaskPullRequest
    handoff: TaskHandoff | null
    deploy: { started: boolean; queued?: boolean; runId?: string; message?: string; error?: string } | null
    autoArchived: boolean
    archiveSkipped?: TaskAutoArchiveSkipped
}

export type TaskHandoffListResponse = {
    handoffs: TaskHandoff[]
    deployAvailable: boolean
}

// --- Workspace users --------------------------------------------------

export const CreateWorkspaceUserRequestSchema = z.object({
    name: z.string().min(1).max(WORKSPACE_USER_NAME_MAX_LENGTH),
    paths: z.array(z.string().min(1)).max(WORKSPACE_USER_MAX_PATHS).default([])
})

export type CreateWorkspaceUserRequest = z.infer<typeof CreateWorkspaceUserRequestSchema>

export const UpdateWorkspaceUserRequestSchema = z.object({
    name: z.string().min(1).max(WORKSPACE_USER_NAME_MAX_LENGTH).optional(),
    paths: z.array(z.string().min(1)).max(WORKSPACE_USER_MAX_PATHS).optional()
})

export type UpdateWorkspaceUserRequest = z.infer<typeof UpdateWorkspaceUserRequestSchema>

export type WorkspaceUserListResponse = {
    workspaceUsers: WorkspaceUser[]
}

export type WorkspaceUserResponse = {
    workspaceUser: WorkspaceUser
}

export const WORKSPACE_USER_RECENT_WORKDIRS_MAX = 6
export const WORKSPACE_USER_PREFERENCES_MAX_BYTES = 32_768

/**
 * Deduplicate and trim a list of recent working directories (preserving order,
 * capped at `limit`). Deduplication uses normalized path comparison so trailing
 * slashes do not produce duplicates while preserving the stored path spelling.
 */
export function normalizeRecentWorkdirs(
    workdirs: readonly string[] | undefined,
    limit = WORKSPACE_USER_RECENT_WORKDIRS_MAX
): string[] {
    if (!workdirs || workdirs.length === 0) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const raw of workdirs) {
        const trimmed = raw.trim()
        if (!trimmed) continue
        const key = normalizeWorkspacePath(trimmed)
        if (!key || seen.has(key)) continue
        seen.add(key)
        result.push(trimmed)
        if (result.length >= limit) break
    }
    return result
}

/** Prepend `workdir` to a user's recent directory list (deduplicated, capped at `limit`). */
export function mergeRecentWorkdirs(
    existing: readonly string[] | undefined,
    workdir: string,
    limit = WORKSPACE_USER_RECENT_WORKDIRS_MAX
): string[] {
    const trimmed = workdir.trim()
    if (!trimmed) return normalizeRecentWorkdirs(existing, limit)
    return normalizeRecentWorkdirs([trimmed, ...(existing ?? [])], limit)
}

/**
 * Cross-device persisted preferences per workspace user.
 *
 * Uses `.passthrough()` so future preference batches can store additional keys
 * without another SQLite migration while known fields remain strongly typed.
 */
export const WorkspaceUserPreferencesSchema = z.object({
    lastWorkdir: z.string().trim().min(1).max(1000).optional(),
    recentWorkdirs: z.array(z.string().trim().min(1).max(1000)).max(20).optional(),
    /** `null` explicitly indicates automatic machine selection. */
    lastMachineId: z.string().trim().min(1).max(200).nullable().optional(),
    lastFlavor: AgentFlavorSchema.optional(),
    lastGoalFlavor: z.enum(GOAL_LEAD_FLAVORS).optional(),
    lastGoalModel: z.string().trim().min(1).max(200).optional(),
    defaultGoalGrantLevel: TaskGoalGrantLevelSchema.optional(),
    /** Reserved extension slots for subsequent cross-device sync batches. */
    consoleChartsHidden: z.boolean().optional(),
    acknowledgedFues: z.array(z.string().trim().min(1).max(120)).max(200).optional()
}).passthrough()

export type WorkspaceUserPreferences = z.infer<typeof WorkspaceUserPreferencesSchema>

export const UpdateWorkspaceUserPreferencesRequestSchema = WorkspaceUserPreferencesSchema
export type UpdateWorkspaceUserPreferencesRequest = z.input<typeof UpdateWorkspaceUserPreferencesRequestSchema>

export type WorkspaceUserPreferencesResponse = {
    workspaceUserId: string
    preferences: WorkspaceUserPreferences
    updatedAt: number
}

// --- Worktree teardown ------------------------------------------------

export const RemoveWorktreeRequestSchema = z.object({
    /** The repository is derived from the worktree itself on the runner; the
     *  hub never names it. */
    worktreePath: z.string().min(1),
    /** Branch to clean up alongside it. Only removed if git says it is fully
     *  merged — see `deleteMergedBranch`. */
    branch: z.string().min(1).optional(),
    /** Remove the worktree even with uncommitted changes in it. */
    force: z.boolean().optional(),
    /** Leave the worktree alone if `branch` has commits it was not created
     *  with. A scheduled run that committed work keeps it for review. */
    keepUnmerged: z.boolean().optional(),
    /** Commit SHA known to be merged on the forge (e.g. a merged PR's headSha).
     *  When `keepUnmerged` is set and the local branch tip matches this SHA,
     *  no unmerged local commits exist beyond the merged PR. */
    mergedHeadSha: z.string().trim().min(7).max(40).optional(),
    /** Only report whether the worktree holds uncommitted work (`dirty` or
     *  `clean`); remove nothing. Lets the hub ask before it stops anything. */
    probe: z.boolean().optional()
})

export type RemoveWorktreeRequest = z.infer<typeof RemoveWorktreeRequestSchema>

export const RemoveWorktreeResponseSchema = z.discriminatedUnion('outcome', [
    z.object({
        outcome: z.literal('removed'),
        branch: z.enum(['deleted', 'kept-unmerged', 'not-found', 'failed', 'skipped'])
    }),
    /** Uncommitted work is present and `force` was not set. Nothing was touched. */
    z.object({
        outcome: z.literal('dirty'),
        changedFiles: z.number(),
        /** Actual checked-out branch in the worktree (omitted on probe-only checks, detached HEAD, or older runners). */
        branch: z.string().min(1).optional(),
        headSha: z.string().min(7).max(40).optional(),
        detached: z.boolean().optional()
    }),
    /** Answer to a `probe`: no uncommitted work (and when `merged: true`, HEAD was also verified safe to reclaim). Nothing was touched. */
    z.object({
        outcome: z.literal('clean'),
        merged: z.boolean().optional(),
        branch: z.string().min(1).optional(),
        headSha: z.string().min(7).max(40).optional(),
        detached: z.boolean().optional()
    }),
    z.object({ outcome: z.literal('not-a-worktree') }),
    /** `keepUnmerged` was set and the worktree's current HEAD carries unmerged commits. Nothing was touched. */
    z.object({
        outcome: z.literal('unmerged'),
        /** Actual checked-out branch in the worktree (omitted on detached HEAD or older runners). */
        branch: z.string().min(1).optional(),
        /** Commit SHA of the worktree's unmerged HEAD (omitted by older runners). */
        headSha: z.string().min(7).max(40).optional(),
        /** True when the worktree is in detached HEAD state. */
        detached: z.boolean().optional()
    }),
    z.object({ outcome: z.literal('error'), message: z.string() })
])

export type RemoveWorktreeResponse = z.infer<typeof RemoveWorktreeResponseSchema>

// --- Machine worktree summaries & cleanup (F15) -----------------------

export const MachineWorktreeSummarySchema = z.object({
    machineId: z.string(),
    totalWorktrees: z.number().int().nonnegative(),
    reclaimableCount: z.number().int().nonnegative(),
    autoReclaimableCount: z.number().int().nonnegative()
})
export type MachineWorktreeSummary = z.infer<typeof MachineWorktreeSummarySchema>

export const MachineWorktreesResponseSchema = z.object({
    summaries: z.array(MachineWorktreeSummarySchema),
    retainDays: z.number().int().nonnegative()
})
export type MachineWorktreesResponse = z.infer<typeof MachineWorktreesResponseSchema>

export const MachineWorktreeCleanupRequestSchema = z.object({
    /** When true (default for manual cleanup), include finished tasks within the retention window. */
    includeRecent: z.boolean().optional(),
    /** Optional subset of finished task IDs to reclaim (required when `force` is true). */
    taskIds: z.array(z.string().min(1)).max(200).optional(),
    /** Force removal of dirty/unmerged worktrees for explicit `taskIds` (unmerged local branches stay via `git branch -d`). */
    force: z.boolean().optional(),
    /** Also archive each successfully cleaned task card in the same operation. */
    archive: z.boolean().optional()
})
export type MachineWorktreeCleanupRequest = z.infer<typeof MachineWorktreeCleanupRequestSchema>

export const MachineWorktreeSkippedItemSchema = z.object({
    taskId: z.string(),
    title: z.string(),
    /** Actual checked-out branch in the worktree (falls back to task branch on older runners; null when detached HEAD). */
    branch: z.string().nullable(),
    /** Commit SHA of the worktree's HEAD when reported by the runner. */
    headSha: z.string().min(7).max(40).optional(),
    /** True when the worktree is currently in detached HEAD state. */
    detached: z.boolean().optional(),
    /** Summary of the task's merged PR when present, so UI can distinguish a merged PR from another unmerged local branch. */
    mergedPull: z.object({
        number: z.number().int().positive(),
        headBranch: z.string().min(1)
    }).optional(),
    worktreePath: z.string(),
    reason: z.enum(['dirty', 'unmerged', 'error']),
    changedFiles: z.number().int().nonnegative().optional(),
    message: z.string().optional(),
    /** Linked session ID so the operator can jump directly into the conversation. */
    sessionId: z.string().nullable().optional(),
    /** Timestamp (ms) of last completion/update for identifying stale worktrees. */
    updatedAt: z.number().optional(),
    /** True when the task card is already archived. */
    archived: z.boolean().optional()
})
export type MachineWorktreeSkippedItem = z.infer<typeof MachineWorktreeSkippedItemSchema>

export const FinishTaskWorktreeRequestSchema = z.object({
    reason: z.enum(['dirty', 'unmerged']).optional(),
    branch: z.string().min(1).optional()
})
export type FinishTaskWorktreeRequest = z.infer<typeof FinishTaskWorktreeRequestSchema>

// --- Task queue, global capacity pulse, batch merge & worktree commits ---

const MachineCapacityPulseItemSchema = z.object({
    machineId: z.string(),
    name: z.string(),
    online: z.boolean(),
    diskLow: z.boolean(),
    running: z.number().int().nonnegative(),
    maxConcurrent: z.number().int().positive(),
    availableSlots: z.number().int().nonnegative(),
    quotaDegradedFlavors: z.array(z.string())
})
export type MachineCapacityPulseItem = z.infer<typeof MachineCapacityPulseItemSchema>

const QueuedTaskPulseItemSchema = z.object({
    taskId: z.string(),
    title: z.string(),
    workdir: z.string(),
    position: z.number().int().positive(),
    queuedAt: z.number(),
    reason: TaskQueueReasonSchema,
    machineId: z.string().nullable()
})
export type QueuedTaskPulseItem = z.infer<typeof QueuedTaskPulseItemSchema>

const TaskQueuePulseResponseSchema = z.object({
    machines: z.array(MachineCapacityPulseItemSchema),
    queued: z.array(QueuedTaskPulseItemSchema),
    totalRunning: z.number().int().nonnegative(),
    totalCapacity: z.number().int().nonnegative(),
    totalAvailableSlots: z.number().int().nonnegative(),
    totalQueued: z.number().int().nonnegative()
})
export type TaskQueuePulseResponse = z.infer<typeof TaskQueuePulseResponseSchema>

export const DequeueTaskRequestSchema = z.object({
    /** Move the dequeued task from `ready` back to `backlog` (defaults to true). */
    moveToBacklog: z.boolean().optional()
})
export type DequeueTaskRequest = z.infer<typeof DequeueTaskRequestSchema>

export const BatchMergeTasksRequestSchema = z.object({
    taskIds: z.array(z.string().trim().min(1)).min(1).max(50),
    method: z.enum(['squash', 'merge', 'rebase']).optional()
})
export type BatchMergeTasksRequest = z.infer<typeof BatchMergeTasksRequestSchema>

const BATCH_MERGE_ITEM_STATUSES = ['merged', 'conflict_requeued', 'skipped', 'failed'] as const

const BatchMergeItemResultSchema = z.object({
    taskId: z.string(),
    prNumber: z.number().int().positive().nullable(),
    status: z.enum(BATCH_MERGE_ITEM_STATUSES),
    message: z.string()
})
export type BatchMergeItemResult = z.infer<typeof BatchMergeItemResultSchema>

const BatchMergeTasksResponseSchema = z.object({
    results: z.array(BatchMergeItemResultSchema),
    summary: z.object({
        total: z.number().int().nonnegative(),
        merged: z.number().int().nonnegative(),
        conflictRequeued: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative()
    })
})
export type BatchMergeTasksResponse = z.infer<typeof BatchMergeTasksResponseSchema>

const WorktreeCommitsResponseSchema = z.object({
    hasCommitsAhead: z.boolean(),
    aheadCount: z.number().int().nonnegative(),
    branch: z.string().nullable(),
    baseRef: z.string().nullable(),
    dirty: z.boolean(),
    reason: z.string().optional()
})
export type WorktreeCommitsResponse = z.infer<typeof WorktreeCommitsResponseSchema>

export const MachineWorktreeCleanupResultSchema = z.object({
    scanned: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    prunedMissing: z.number().int().nonnegative(),
    archived: z.number().int().nonnegative().optional(),
    skippedDirty: z.number().int().nonnegative(),
    skippedUnmerged: z.number().int().nonnegative(),
    skippedOther: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
    skippedItems: z.array(MachineWorktreeSkippedItemSchema).optional()
})
export type MachineWorktreeCleanupResult = z.infer<typeof MachineWorktreeCleanupResultSchema>

export const MachineWorktreeCleanupResponseSchema = z.object({
    result: MachineWorktreeCleanupResultSchema,
    summary: MachineWorktreeSummarySchema
})
export type MachineWorktreeCleanupResponse = z.infer<typeof MachineWorktreeCleanupResponseSchema>

// --- Team & Personal Skill Repositories (F9) --------------------------

export const SkillRepoScopeSchema = z.enum(['team', 'user'])
export type SkillRepoScope = z.infer<typeof SkillRepoScopeSchema>

export const SkillSourceSchema = z.enum(['local', 'personal', 'team'])
export type SkillSource = z.infer<typeof SkillSourceSchema>

const SAFE_REPO_URL_RE = /^(?:https?:\/\/|ssh:\/\/|file:\/\/|git@[^\s:]+:|\/)/
const SAFE_GIT_BRANCH_RE = /^[A-Za-z0-9._/-]+$/
const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9._-]{1,100})$/
const HOSTED_TREE_URL_RE = /^(https?:\/\/[^/\s?#]+\/[^/\s?#]+\/[^/\s?#]+?)(?:\.git)?\/(?:-\/)?tree\/([^/\s?#]+)(?:\/([^\s?#]+))?\/?$/

export type ParsedSkillRepoInput = {
    repoUrl: string
    name: string
    branch?: string
    subdir?: string
}

function deriveRepoNameFromUrl(rawUrl: string): string {
    const cleaned = rawUrl.trim().replace(/[?#].*$/, '').replace(/\/+$/, '')
    const tail = cleaned.split(/[/:]/).filter((part) => part.length > 0).pop() ?? ''
    const stripped = tail.replace(/\.git$/i, '').trim()
    if (!stripped || stripped === '.' || stripped === '..') {
        return 'skills'
    }
    return stripped.slice(0, 80)
}

/**
 * Normalizes a human-pasted skill repository input:
 * - `owner/repo` -> `https://github.com/owner/repo.git`
 * - `https://host/owner/repo/tree/<branch>[/<subdir>]` (or GitLab `/-/tree/...`)
 *   -> extracts clone URL, branch, and optional subdir
 * - Standard git URLs / local paths -> keeps URL as-is and derives repo name
 */
export function parseSkillRepoInput(raw: string): ParsedSkillRepoInput | null {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > 512 || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
        return null
    }

    const shorthand = trimmed.match(GITHUB_SHORTHAND_RE)
    if (shorthand) {
        const owner = shorthand[1]
        const repoPart = shorthand[2].replace(/\.git$/i, '')
        if (!repoPart || repoPart === '.' || repoPart === '..' || repoPart.startsWith('-')) {
            return null
        }
        return {
            repoUrl: `https://github.com/${owner}/${repoPart}.git`,
            name: repoPart.slice(0, 80)
        }
    }

    const treeMatch = trimmed.match(HOSTED_TREE_URL_RE)
    if (treeMatch) {
        const baseUrl = `${treeMatch[1]}.git`
        const branch = treeMatch[2]
        const rawSubdir = treeMatch[3] ? normalizeSkillRepoSubdir(treeMatch[3]) : null
        if (
            isValidSkillRepoUrl(baseUrl)
            && isValidSkillRepoBranch(branch)
            && (!rawSubdir || isValidSkillRepoSubdir(rawSubdir))
        ) {
            return {
                repoUrl: baseUrl,
                name: deriveRepoNameFromUrl(baseUrl),
                branch,
                ...(rawSubdir ? { subdir: rawSubdir } : {})
            }
        }
    }

    if (!isValidSkillRepoUrl(trimmed)) {
        return null
    }

    return {
        repoUrl: trimmed,
        name: deriveRepoNameFromUrl(trimmed)
    }
}

export function isValidSkillRepoUrl(raw: string): boolean {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > 512) return false
    if (trimmed.startsWith('-')) return false
    if (/[\s\0]/.test(trimmed)) return false
    return SAFE_REPO_URL_RE.test(trimmed)
}

export function isValidSkillRepoBranch(raw: string): boolean {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > 128) return false
    if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.endsWith('.')) return false
    if (trimmed.includes('..') || trimmed.includes('//') || trimmed.includes('@{')) return false
    return SAFE_GIT_BRANCH_RE.test(trimmed)
}

export function normalizeSkillRepoSubdir(raw: string | null | undefined): string | null {
    if (raw === undefined || raw === null) return null
    const cleaned = raw.trim().replace(/^\/+|\/+$/g, '')
    return cleaned.length > 0 ? cleaned : null
}

export function isValidSkillRepoSubdir(raw: string): boolean {
    const trimmed = raw.trim()
    if (!trimmed) return true
    if (trimmed.length > 256 || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
        return false
    }
    const parts = trimmed.split('/').filter((part) => part.length > 0)
    return parts.every((part) => part !== '.' && part !== '..')
}

export const SkillRepoSchema = z.object({
    id: z.string(),
    namespace: z.string(),
    scope: SkillRepoScopeSchema,
    workspaceUserId: z.string().nullable(),
    name: z.string(),
    repoUrl: z.string(),
    branch: z.string(),
    subdir: z.string().nullable(),
    enabled: z.boolean(),
    lastSyncedAt: z.number().nullable(),
    lastCommitSha: z.string().nullable(),
    lastError: z.string().nullable(),
    skillCount: z.number().int().nonnegative(),
    createdAt: z.number(),
    updatedAt: z.number()
})
export type SkillRepo = z.infer<typeof SkillRepoSchema>

export const SyncedSkillEntrySchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    source: z.enum(['personal', 'team']),
    repoId: z.string(),
    repoName: z.string()
})
export type SyncedSkillEntry = z.infer<typeof SyncedSkillEntrySchema>

export const CreateSkillRepoRequestSchema = z.object({
    scope: SkillRepoScopeSchema,
    workspaceUserId: z.string().trim().min(1).nullable().optional(),
    name: z.string().trim().max(80).optional(),
    repoUrl: z.string().trim().refine((val) => parseSkillRepoInput(val) !== null, {
        message: 'Enter owner/repo, a Git URL (https://, ssh://, git@host:, file://), or a local /path'
    }),
    branch: z.string().trim().refine((val) => val === '' || isValidSkillRepoBranch(val), {
        message: 'Invalid git branch name'
    }).optional(),
    subdir: z.string().trim().refine(isValidSkillRepoSubdir, {
        message: 'Subdirectory must be a relative path without ..'
    }).nullable().optional()
}).superRefine((data, ctx) => {
    if (data.scope === 'user' && !data.workspaceUserId) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['workspaceUserId'],
            message: 'Personal skill repositories require a workspace user'
        })
    }
    if (data.scope === 'team' && data.workspaceUserId) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['workspaceUserId'],
            message: 'Team skill repositories cannot be bound to a workspace user'
        })
    }
})
export type CreateSkillRepoRequest = z.input<typeof CreateSkillRepoRequestSchema>

export const UpdateSkillRepoRequestSchema = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    repoUrl: z.string().trim().refine(isValidSkillRepoUrl, {
        message: 'Repository URL must start with https://, http://, ssh://, git@host:, file://, or /'
    }).optional(),
    branch: z.string().trim().refine(isValidSkillRepoBranch, {
        message: 'Invalid git branch name'
    }).optional(),
    subdir: z.string().trim().refine(isValidSkillRepoSubdir, {
        message: 'Subdirectory must be a relative path without ..'
    }).nullable().optional(),
    enabled: z.boolean().optional()
})
export type UpdateSkillRepoRequest = z.infer<typeof UpdateSkillRepoRequestSchema>

export const SkillRepoListResponseSchema = z.object({
    repos: z.array(SkillRepoSchema),
    skills: z.array(SyncedSkillEntrySchema)
})
export type SkillRepoListResponse = z.infer<typeof SkillRepoListResponseSchema>

export const SkillRepoResponseSchema = z.object({
    repo: SkillRepoSchema,
    skills: z.array(SyncedSkillEntrySchema)
})
export type SkillRepoResponse = z.infer<typeof SkillRepoResponseSchema>

export const CliResolveSkillRequestSchema = z.object({
    sessionId: z.string().min(1),
    name: z.string().trim().min(1).max(128)
})
export type CliResolveSkillRequest = z.infer<typeof CliResolveSkillRequestSchema>

export const CliResolvedSkillSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    body: z.string(),
    source: z.enum(['personal', 'team']),
    repoName: z.string()
})
export type CliResolvedSkill = z.infer<typeof CliResolvedSkillSchema>

export const CliResolveSkillResponseSchema = z.object({
    skill: CliResolvedSkillSchema.nullable()
})
export type CliResolveSkillResponse = z.infer<typeof CliResolveSkillResponseSchema>

// --- Workspace repository auto-discovery (Gardener & Triggers) --------

export const DiscoveredWorkspaceRepoSchema = z.object({
    workdir: z.string().min(1),
    name: z.string().min(1),
    repoUrl: z.string().nullable(),
    displaySlug: z.string().nullable(),
    machineId: z.string().nullable().optional()
})
export type DiscoveredWorkspaceRepo = z.infer<typeof DiscoveredWorkspaceRepoSchema>

export const GardenerDiscoveredRepoSchema = DiscoveredWorkspaceRepoSchema.extend({
    configured: z.boolean()
})
export type GardenerDiscoveredRepo = z.infer<typeof GardenerDiscoveredRepoSchema>

export const DiscoverWorkspaceReposResponseSchema = z.object({
    repos: z.array(DiscoveredWorkspaceRepoSchema)
})
export type DiscoverWorkspaceReposResponse = z.infer<typeof DiscoverWorkspaceReposResponseSchema>

export const GardenerDiscoverReposResponseSchema = z.object({
    repos: z.array(GardenerDiscoveredRepoSchema)
})
export type GardenerDiscoverReposResponse = z.infer<typeof GardenerDiscoverReposResponseSchema>

// --- Single-machine multi-account quota hot-swap probe ----------------

export const AccountHotSwapProbeRequestSchema = z.object({
    provider: z.enum(['codex', 'claude']),
    currentAccountId: z.string().nullable().optional(),
    excludeAccountIds: z.array(z.string()).optional(),
    resetsAtMs: z.number().nullable().optional(),
    reason: z.string().nullable().optional()
})
export type AccountHotSwapProbeRequest = z.infer<typeof AccountHotSwapProbeRequestSchema>

export const AccountHotSwapProbeResponseSchema = z.object({
    canHotSwap: z.boolean(),
    targetAccountId: z.string().nullable(),
    autoHotSwap: z.boolean(),
    allCoolingDown: z.boolean(),
    earliestResetAtMs: z.number().nullable()
})
export type AccountHotSwapProbeResponse = z.infer<typeof AccountHotSwapProbeResponseSchema>
