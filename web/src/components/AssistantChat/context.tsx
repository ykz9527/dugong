import type { ReactNode } from 'react'
import { createContext, useContext } from 'react'
import type { ApiClient } from '@/api/client'
import type { TerminalToolDisplayMode } from '@/hooks/useTerminalToolDisplayMode'
import type { FueStatus } from '@/lib/use-fue'
import type { AssistantMemory, PermissionMode } from '@hapi/protocol'
import type { SessionMetadataSummary } from '@/types/api'

export type OlderHistoryLoadResult = 'loaded' | 'transient-stop' | 'terminal-stop'

export type AutoSavedChatMemoryState = {
    memory: AssistantMemory
    undoing?: boolean
    undone?: boolean
}

export type HappyChatContextValue = {
    api: ApiClient
    sessionId: string
    metadata: SessionMetadataSummary | null
    terminalToolDisplayMode: TerminalToolDisplayMode
    /**
     * The permission mode the operator has selected, and the one the agent
     * process is actually running under. They diverge when a mode that only
     * binds at process start is picked mid-turn, which is precisely when a
     * permission request needs to explain why it is still being asked.
     */
    permissionMode?: PermissionMode
    activePermissionMode?: PermissionMode
    /** Hub-wide AGENT_NOTIFY_SUMMARY chat display; polled once at chat shell. */
    showSessionSummaryInChat: boolean
    disabled: boolean
    onRefresh: () => void
    onRetryMessage?: (localId: string) => void
    historyActionPending?: boolean
    onForkConversation?: (messageLocalId?: string) => Promise<void>
    onRewindConversation?: (messageLocalId: string) => Promise<void>
    isLatestCompletedBoundary?: (messageId: string) => boolean
    onShareTurn?: (
        messageElement: HTMLElement | string | null,
        clientY?: number,
        fallbackSnapshot?: { html: string; text: string; role?: 'user' | 'assistant' }
    ) => void
    hasMoreMessages: boolean
    isSyncingTail: boolean
    isLoadingMoreMessages: boolean
    onNestedScrollFollowChange?: (followLatest: boolean) => void
    loadOlderMessagesPreservingScroll: () => Promise<OlderHistoryLoadResult>
    /** Type a command at the session's shell prompt; absent when there is no live shell. */
    onRunInTerminal?: (command: string) => void
    /** Active workspace member "save lesson / mark as correction" handler for regular user messages. */
    onMarkCorrection?: (payload: { text: string; messageId?: string; preferRuleUpgrade?: boolean }) => void
    correctionFueStatus?: FueStatus
    isCorrectionHintDismissed?: (messageId: string) => boolean
    onDismissCorrectionHint?: (messageId: string) => void
    /** Silent high-confidence auto-memory save & single-line Undo / Promote controls. */
    onAutoSaveCorrectionMemory?: (payload: { text: string; messageId: string }) => void
    getAutoSavedMemory?: (messageId: string) => AutoSavedChatMemoryState | null
    onUndoAutoSavedMemory?: (messageId: string) => void
    onPromoteAutoSavedMemory?: (payload: { text: string; messageId: string }) => void
}

const HappyChatContext = createContext<HappyChatContextValue | null>(null)

export function HappyChatProvider(props: { value: HappyChatContextValue; children: ReactNode }) {
    return (
        <HappyChatContext.Provider value={props.value}>
            {props.children}
        </HappyChatContext.Provider>
    )
}

export function useOptionalHappyChatContext(): HappyChatContextValue | null {
    return useContext(HappyChatContext)
}

export function useHappyChatContext(): HappyChatContextValue {
    const ctx = useOptionalHappyChatContext()
    if (!ctx) {
        throw new Error('HappyChatContext is missing')
    }
    return ctx
}
