import type { AgentFlavor } from '@hapi/protocol'
import type { CopilotAgentMode } from '@hapi/protocol'

export interface SpawnSessionOptions {
    machineId?: string
    directory: string
    sessionId?: string
    // Existing hub session id to reuse (reopen/resume). Distinct from the legacy
    // `sessionId` field above (reserved/unused by spawn): when set, the CLI boots
    // with `--hapi-session-id` so the child reuses the existing hub row (stable
    // id) instead of minting a new one. Set only by the hub reopen/resume path.
    existingSessionId?: string
    resumeSessionId?: string
    approvedNewDirectoryCreation?: boolean
    agent?: AgentFlavor
    model?: string
    effort?: string
    modelReasoningEffort?: string
    yolo?: boolean
    permissionMode?: string
    serviceTier?: string
    collaborationMode?: 'default' | 'plan'
    copilotAgentMode?: CopilotAgentMode
    token?: string
    sessionType?: 'simple' | 'worktree'
    worktreeName?: string
    /** Commit-ish the task's worktree branch starts from. See `createWorktree`. */
    worktreeBaseRef?: string
    startingMode?: 'remote' | 'pty'
    /** Claude: spawn with --fork-session after --resume. */
    forkSession?: boolean
    /**
     * Spawn a workspace user's task assistant. The
     * runner picks the directory itself — `<DUGONG_HOME>/assistant/<id>` — and
     * passes only those `addDirs` that sit inside its workspace roots.
     */
    assistant?: { workspaceUserId: string; addDirs: string[] }
    /** Bug fix card: Claude or agy in a fresh worktree, run inside the bugfix sandbox. */
    sandbox?: 'bugfix'
    /** dugong 2.0 pilot task session: inject lightweight `submit_handoff` system hint. */
    pilotHandoff?: boolean
    /** dugong 2.0 F8: compact repo/task memory index for pilot task sessions. */
    taskMemoryIndex?: string
    /** Goal lead: the goal this Claude session leads (gets the goal-lead tools). */
    goalLead?: string
    /** Preferred isolated account id (or 'system-default') for Codex/Claude launches. */
    accountId?: string
    /** Account id to exclude during launch / hot-swap selection. */
    excludeAccountId?: string
    /** Require a healthy alternate account for quota hot-swap instead of reusing excluded/cooling accounts. */
    hotSwapAccount?: boolean
}

export type SpawnSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'requestToApproveDirectoryCreation'; directory: string }
    | { type: 'error'; errorMessage: string }
