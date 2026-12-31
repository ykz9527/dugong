import { Hono, type Context } from 'hono'
import {
    ApplyCorrectionRequestSchema,
    AutoMemoryCorrectionRequestSchema,
    CREATABLE_AGENT_FLAVORS,
    DEFAULT_AGY_PERMISSION_MODE,
    DEFAULT_CLAUDE_PERMISSION_MODE,
    DEFAULT_CODEX_PERMISSION_MODE,
    SuggestCorrectionRequestSchema,
    TaskSpawnConfigSchema,
    assistantRepoKey,
    isOwnedByWorkspaceUser,
    type AgentFlavor,
    type ApplyCorrectionResponse,
    type AutoMemoryCorrectionResponse,
    type SuggestCorrectionResponse,
    type TaskSpawnConfig
} from '@hapi/protocol'
import { pickHostMachine } from '../../bugReports/triage'
import {
    createUniqueFeedbackMemory,
    saveSilentRepoFeedbackMemory
} from '../../corrections/autoMemory'
import {
    buildCorrectionTaskPrompt,
    extractInvokedSkillNames,
    suggestCorrection,
    type CorrectionCompleteFn,
    type CorrectionContextMessage,
    type CorrectionSkillTaskTarget
} from '../../corrections/suggest'
import { buildHydratedTaskUpdatedEvent } from '../../handoff/taskSummaries'
import type { Pilot } from '../../pilot'
import type { SkillRepoService } from '../../skills/skillRepoService'
import {
    type Store,
    type StoredMessage,
    type StoredSession,
    type StoredTask,
    type StoredWorkspaceUser
} from '../../store'
import type { SyncEngine, SyncEvent } from '../../sync/syncEngine'
import type { TaskOrchestrator } from '../../sync/taskOrchestrator'
import type { WebAppEnv } from '../middleware/auth'
import { assertTaskAccess, assertWorkdirAccess, getAuthUser, resolveCallerWorkspaceUserId } from '../middleware/authz'
import { toTask } from './tasks'

/**
 * dugong 2.0 "mark as correction" routes (`docs/dugong-2.0/frontend-changes.html` §5):
 *
 * - `POST /api/corrections/suggest`: runs a fast tool-less one-shot classifier
 *   (falling back cleanly to deterministic defaults if unavailable/slow) to
 *   recommend which layer (`lint`, `rule`, `skill`, `memory`) fits best.
 * - `POST /api/corrections/apply`: persists `memory` directly into
 *   `assistant_memories` (`type: 'feedback'`), or opens a `backlog` learning
 *   card in `tasks` for `lint` / `rule` / `skill`.
 *
 * Available to all active workspace users within their own workspace paths.
 */

type SessionMetaLike = {
    path?: unknown
    machineId?: unknown
    flavor?: unknown
    role?: unknown
    workspaceUserId?: unknown
    worktree?: { basePath?: unknown; worktreePath?: unknown } | null
}

function readSessionMeta(session: StoredSession): SessionMetaLike {
    return (session.metadata && typeof session.metadata === 'object' ? session.metadata : {}) as SessionMetaLike
}

function resolveWorkdir(
    task: StoredTask | null,
    session: StoredSession,
    user: StoredWorkspaceUser
): string | null {
    if (task?.workdir) return task.workdir
    const meta = readSessionMeta(session)
    if (typeof meta.worktree?.basePath === 'string' && meta.worktree.basePath.trim()) {
        return meta.worktree.basePath.trim()
    }
    if (typeof meta.path === 'string' && meta.path.trim()) {
        return meta.path.trim()
    }
    return user.paths[0] ?? null
}

function ensureAutonomousPermissionMode(spawn: TaskSpawnConfig): TaskSpawnConfig {
    if (spawn.permissionMode && spawn.permissionMode !== 'default' && spawn.permissionMode !== 'plan' && spawn.permissionMode !== 'request-review') {
        return spawn
    }
    if (spawn.flavor === 'agy') return { ...spawn, permissionMode: DEFAULT_AGY_PERMISSION_MODE }
    if (spawn.flavor === 'claude') return { ...spawn, permissionMode: DEFAULT_CLAUDE_PERMISSION_MODE }
    if (spawn.flavor === 'codex') return { ...spawn, permissionMode: DEFAULT_CODEX_PERMISSION_MODE }
    return spawn
}

function resolveTaskSpawn(task: StoredTask | null, session: StoredSession): TaskSpawnConfig {
    if (task) {
        const parsed = TaskSpawnConfigSchema.safeParse(task.spawn)
        if (parsed.success) {
            const { adoptedSessionId: _a, adoptedNativeSessionId: _b, sandbox: _c, ...clean } = parsed.data
            if ((CREATABLE_AGENT_FLAVORS as readonly string[]).includes(clean.flavor)) {
                return ensureAutonomousPermissionMode(clean)
            }
            return ensureAutonomousPermissionMode({ ...clean, flavor: 'claude' })
        }
    }
    const meta = readSessionMeta(session)
    if (typeof meta.flavor === 'string' && (CREATABLE_AGENT_FLAVORS as readonly string[]).includes(meta.flavor)) {
        return ensureAutonomousPermissionMode({ flavor: meta.flavor as AgentFlavor })
    }
    return ensureAutonomousPermissionMode({ flavor: 'claude' })
}

function extractMessageText(message: StoredMessage): CorrectionContextMessage | null {
    const content = message.content as {
        role?: unknown
        content?: { type?: unknown; text?: unknown; data?: { type?: unknown; message?: unknown; text?: unknown } }
    } | null
    if (!content || typeof content !== 'object') return null
    if (content.role === 'user') {
        const text = typeof content.content?.text === 'string' ? content.content.text.trim() : ''
        return text ? { role: 'user', text } : null
    }
    if (content.role === 'agent') {
        const inner = content.content
        if (inner?.type === 'text' && typeof inner.text === 'string' && inner.text.trim()) {
            return { role: 'agent', text: inner.text.trim() }
        }
        if (inner?.data && typeof inner.data === 'object') {
            const text = typeof inner.data.message === 'string'
                ? inner.data.message.trim()
                : typeof inner.data.text === 'string'
                    ? inner.data.text.trim()
                    : ''
            return text ? { role: 'agent', text } : null
        }
    }
    return null
}

function loadContextMessages(
    store: Store,
    sessionId: string,
    messageSeq?: number | null
): CorrectionContextMessage[] {
    const recent = store.messages.getMessages(sessionId, 30).reverse()
    const filtered = typeof messageSeq === 'number'
        ? recent.filter((msg) => msg.seq < messageSeq)
        : recent
    const extracted: CorrectionContextMessage[] = []
    for (const msg of filtered) {
        const parsed = extractMessageText(msg)
        if (parsed) extracted.push(parsed)
    }
    return extracted.slice(-3)
}

export type CorrectionRecordedNotice = {
    namespace: string
    workspaceUserId: string
    sessionId: string
    workdir: string | null
    taskId?: string | null
    summary: string
    target: 'lint' | 'rule' | 'skill' | 'memory'
    captureSource: 'auto_memory' | 'manual_apply'
    messageSeq?: number | null
    signals?: readonly string[]
}

export function createCorrectionRoutes(options: {
    store: Store
    pilot: Pilot
    getSyncEngine: () => SyncEngine | null
    getTaskOrchestrator?: () => TaskOrchestrator | null
    skillRepoService?: SkillRepoService | null
    isReviewing?: (taskId: string) => boolean
    publish: (event: SyncEvent) => void
    onCorrectionRecorded?: (notice: CorrectionRecordedNotice) => void
    complete?: CorrectionCompleteFn | null
}): Hono<WebAppEnv> {
    const {
        store,
        pilot,
        getSyncEngine,
        getTaskOrchestrator,
        skillRepoService,
        isReviewing,
        publish,
        onCorrectionRecorded
    } = options
    const app = new Hono<WebAppEnv>()

    const resolveCorrectionContext = (
        c: Context<WebAppEnv>,
        workspaceUserId: string,
        sessionId: string
    ): { namespace: string; user: StoredWorkspaceUser; session: StoredSession; task: StoredTask | null } | Response => {
        const namespace = c.get('namespace')
        const resolvedId = resolveCallerWorkspaceUserId(c, workspaceUserId, { strict: true })
        if (resolvedId instanceof Response) return resolvedId
        if (!resolvedId) return c.json({ error: 'Workspace user not found' }, 404)
        const user = store.workspaceUsers.get(resolvedId, namespace)
        if (!user) return c.json({ error: 'Workspace user not found' }, 404)
        if (!pilot.includesUser(user)) {
            return c.json({ error: 'Workspace user is disabled' }, 403)
        }
        const session = store.sessions.getSession(sessionId)
        if (!session || session.namespace !== namespace) {
            return c.json({ error: 'Session not found' }, 404)
        }
        const rawTask = store.tasks.getBySession(sessionId)
        const task = rawTask && rawTask.namespace === namespace ? rawTask : null
        const authUser = getAuthUser(c)
        if (authUser && authUser.role !== 'admin') {
            if (task) {
                const taskDenied = assertTaskAccess(c, store, task)
                if (taskDenied) return taskDenied
            } else {
                const meta = readSessionMeta(session)
                const isOwnAssistant = meta.role === 'assistant' && meta.workspaceUserId === user.id
                const sessionOwned = isOwnAssistant || isOwnedByWorkspaceUser(
                    [
                        typeof meta.path === 'string' ? meta.path : null,
                        typeof meta.worktree?.basePath === 'string' ? meta.worktree.basePath : null,
                        typeof meta.worktree?.worktreePath === 'string' ? meta.worktree.worktreePath : null
                    ],
                    user.paths
                )
                if (!sessionOwned) {
                    return c.json({ error: 'Session access denied' }, 403)
                }
            }
        }
        return { namespace, user, session, task }
    }

    const defaultComplete: CorrectionCompleteFn = async (request) => {
        const engine = getSyncEngine()
        const machine = engine ? pickHostMachine(engine) : undefined
        if (!engine || !machine) throw new Error('No runner online')
        return await engine.oneShotPrompt(machine.id, {
            system: request.system,
            prompt: request.prompt,
            ...(request.flavor !== 'claude' ? { flavor: request.flavor } : {}),
            model: request.model
        })
    }

    app.post('/corrections/suggest', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = SuggestCorrectionRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const ctx = resolveCorrectionContext(c, parsed.data.workspaceUserId, parsed.data.sessionId)
        if (ctx instanceof Response) return ctx

        const workdir = resolveWorkdir(ctx.task, ctx.session, ctx.user)
        const context = loadContextMessages(store, ctx.session.id, parsed.data.messageSeq)
        const complete = options.complete === undefined ? defaultComplete : options.complete
        const editable = skillRepoService
            ? await skillRepoService.listEditableSkillsForUser(ctx.namespace, ctx.user)
            : { repos: [], skills: [] }
        const invokedSkills = extractInvokedSkillNames(parsed.data.messageText, context)

        const suggestion = await suggestCorrection({
            messageText: parsed.data.messageText,
            context,
            workdir,
            taskTitle: ctx.task?.title ?? null,
            skills: editable.skills,
            skillRepos: editable.repos,
            invokedSkills,
            complete
        })

        const response: SuggestCorrectionResponse = {
            suggestion,
            workdir,
            ...(editable.repos.length > 0 ? { skillRepos: editable.repos } : {}),
            ...(editable.skills.length > 0 ? { skills: editable.skills } : {})
        }
        return c.json(response)
    })

    app.post('/corrections/auto-memory', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = AutoMemoryCorrectionRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const input = parsed.data
        const ctx = resolveCorrectionContext(c, input.workspaceUserId, input.sessionId)
        if (ctx instanceof Response) return ctx

        if (readSessionMeta(ctx.session).role === 'assistant') {
            const response: AutoMemoryCorrectionResponse = {
                saved: false,
                deduped: false,
                memory: null,
                skippedReason: 'assistant_session'
            }
            return c.json(response)
        }

        const workdir = resolveWorkdir(ctx.task, ctx.session, ctx.user)
        if (!workdir) {
            const response: AutoMemoryCorrectionResponse = {
                saved: false,
                deduped: false,
                memory: null,
                skippedReason: 'no_workdir'
            }
            return c.json(response)
        }
        const workdirDenied = assertWorkdirAccess(c, store, workdir)
        if (workdirDenied) return workdirDenied

        const saved = saveSilentRepoFeedbackMemory({
            store,
            namespace: ctx.namespace,
            workspaceUserId: ctx.user.id,
            workdir,
            rawText: input.messageText,
            kind: 'chat_correction',
            sessionId: ctx.session.id,
            messageSeq: input.messageSeq ?? null,
            sourceTaskId: ctx.task?.id ?? null,
            publish
        })

        if (saved.outcome === 'skipped') {
            const response: AutoMemoryCorrectionResponse = {
                saved: false,
                deduped: false,
                memory: null,
                skippedReason: saved.reason
            }
            return c.json(response)
        }

        if (saved.outcome === 'deduped') {
            const response: AutoMemoryCorrectionResponse = {
                saved: false,
                deduped: true,
                memory: saved.memory
            }
            return c.json(response)
        }

        try {
            onCorrectionRecorded?.({
                namespace: ctx.namespace,
                workspaceUserId: ctx.user.id,
                sessionId: ctx.session.id,
                workdir,
                taskId: ctx.task?.id ?? null,
                summary: input.messageText,
                target: 'memory',
                captureSource: 'auto_memory',
                messageSeq: input.messageSeq ?? null,
                signals: saved.signals
            })
        } catch (error) {
            console.warn('[corrections] onCorrectionRecorded hook failed:', error)
        }

        const response: AutoMemoryCorrectionResponse = {
            saved: true,
            deduped: false,
            memory: saved.memory
        }
        return c.json(response, 201)
    })

    app.post('/corrections/apply', async (c) => {
        const body = await c.req.json().catch(() => null)
        const parsed = ApplyCorrectionRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, 400)
        }
        const input = parsed.data
        const ctx = resolveCorrectionContext(c, input.workspaceUserId, input.sessionId)
        if (ctx instanceof Response) return ctx

        const workdir = resolveWorkdir(ctx.task, ctx.session, ctx.user)

        if (input.target === 'memory') {
            const useRepoScope = input.memoryScope !== 'user' && Boolean(workdir)
            const memory = createUniqueFeedbackMemory(store, {
                namespace: ctx.namespace,
                workspaceUserId: ctx.user.id,
                scope: useRepoScope ? 'repo' : 'user',
                scopeRef: useRepoScope && workdir ? assistantRepoKey(workdir) : ctx.user.id,
                name: input.title,
                description: input.description,
                body: input.content,
                source: { sessionId: ctx.session.id, messageSeq: input.messageSeq ?? null }
            })
            store.taskCorrections.record({
                namespace: ctx.namespace,
                workspaceUserId: ctx.user.id,
                sessionId: ctx.session.id,
                sourceTaskId: ctx.task?.id ?? null,
                workdir: useRepoScope ? workdir : null,
                target: 'memory',
                title: input.title,
                description: input.description,
                targetLabel: useRepoScope ? null : 'user',
                createdMemoryId: memory.id
            })
            publish({
                type: 'assistant-memory-updated',
                namespace: ctx.namespace,
                workspaceUserId: ctx.user.id,
                memoryId: memory.id
            })
            if (useRepoScope && workdir) {
                try {
                    onCorrectionRecorded?.({
                        namespace: ctx.namespace,
                        workspaceUserId: ctx.user.id,
                        sessionId: ctx.session.id,
                        workdir,
                        taskId: ctx.task?.id ?? null,
                        summary: input.originalMessage ?? input.description,
                        target: 'memory',
                        captureSource: 'manual_apply',
                        messageSeq: input.messageSeq ?? null
                    })
                } catch (error) {
                    console.warn('[corrections] onCorrectionRecorded hook failed:', error)
                }
            }
            const response: ApplyCorrectionResponse = { target: 'memory', memory }
            return c.json(response, 201)
        }

        let taskWorkdir = workdir
        let taskBaseRef: string | undefined
        let skillTarget: CorrectionSkillTaskTarget | null = null

        if (input.target === 'skill' && input.skillRepoId) {
            if (!skillRepoService) {
                return c.json({ error: 'Skill repository service is unavailable' }, 503)
            }
            const visibleRepos = store.skillRepos.listForScope(ctx.namespace, [ctx.user.id])
            const repo = visibleRepos.find((candidate) => candidate.id === input.skillRepoId && candidate.enabled)
            if (!repo) {
                return c.json({ error: 'Skill repository not found or not accessible for this user' }, 404)
            }
            let existingSkill: { name: string; relativePath: string; description?: string } | null = null
            if (input.skillName) {
                const found = await skillRepoService.findSkillInRepo(repo, input.skillName)
                if (!found) {
                    return c.json({ error: `Skill "${input.skillName}" was not found in "${repo.name}"` }, 400)
                }
                existingSkill = {
                    name: found.name,
                    relativePath: found.relativePath,
                    ...(found.description ? { description: found.description } : {})
                }
            }
            try {
                taskWorkdir = await skillRepoService.resolveOrPrepareSkillRepoWorkdir(repo, ctx.user)
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                return c.json({ error: message }, 400)
            }
            if (repo.branch.trim()) {
                taskBaseRef = repo.branch.trim()
            }
            skillTarget = {
                repoName: repo.name,
                subdir: repo.subdir,
                existingSkill
            }
        }

        if (!taskWorkdir) {
            return c.json({ error: 'No repository directory available to create a learning task' }, 400)
        }
        if (!skillTarget) {
            const workdirDenied = assertWorkdirAccess(c, store, taskWorkdir)
            if (workdirDenied) return workdirDenied
        }

        const engine = getSyncEngine()
        const meta = readSessionMeta(ctx.session)
        const sessionMachineId = typeof meta.machineId === 'string' && meta.machineId.trim()
            ? meta.machineId.trim()
            : null
        const preferredMachineId = ctx.task?.machineId ?? sessionMachineId ?? null
        const onlineMachineId = engine
            ? (
                preferredMachineId && engine.getMachine(preferredMachineId)?.active === true
                    ? preferredMachineId
                    : (pickHostMachine(engine)?.id ?? engine.getOnlineMachinesByNamespace(ctx.namespace)[0]?.id ?? null)
            )
            : preferredMachineId
        const machineId = onlineMachineId ?? preferredMachineId
        const spawn = resolveTaskSpawn(ctx.task, ctx.session)
        const prompt = buildCorrectionTaskPrompt({
            target: input.target,
            title: input.title,
            description: input.description,
            content: input.content,
            originalMessage: input.originalMessage,
            sessionId: ctx.session.id,
            skillTarget
        })

        const created = store.tasks.create({
            namespace: ctx.namespace,
            title: input.title,
            prompt,
            workdir: taskWorkdir,
            ...(taskBaseRef ? { baseRef: taskBaseRef } : {}),
            machineId,
            column: 'backlog',
            isolation: 'worktree',
            spawn
        })
        const targetLabel = skillTarget
            ? (skillTarget.existingSkill ? skillTarget.existingSkill.relativePath : (skillTarget.subdir || 'skills'))
            : input.target === 'rule'
                ? 'AGENTS.md'
                : input.target === 'lint'
                    ? 'rules/ast-grep'
                    : 'skills'
        // Record in `task_corrections` before starting so the task is marked as a
        // background lesson card (excluded from the main task sidebar) before any
        // `task-updated` SSE event fires.
        store.taskCorrections.record({
            namespace: ctx.namespace,
            workspaceUserId: ctx.user.id,
            sessionId: ctx.session.id,
            sourceTaskId: ctx.task?.id ?? null,
            workdir: taskWorkdir,
            target: input.target,
            title: input.title,
            description: input.description,
            targetLabel,
            createdTaskId: created.id
        })
        try {
            onCorrectionRecorded?.({
                namespace: ctx.namespace,
                workspaceUserId: ctx.user.id,
                sessionId: ctx.session.id,
                workdir: taskWorkdir,
                taskId: ctx.task?.id ?? null,
                summary: input.originalMessage ?? input.description,
                target: input.target,
                captureSource: 'manual_apply',
                messageSeq: input.messageSeq ?? null
            })
        } catch (error) {
            console.warn('[corrections] onCorrectionRecorded hook failed:', error)
        }

        const shouldStart = input.start !== false
        let started = false
        let startError: string | null = null
        const orchestrator = getTaskOrchestrator?.() ?? null
        if (shouldStart) {
            if (orchestrator && onlineMachineId) {
                const outcome = await orchestrator.startTask(created.id, ctx.namespace)
                if (outcome.outcome === 'started') {
                    started = true
                } else {
                    startError = 'message' in outcome ? outcome.message : outcome.outcome
                }
            } else if (orchestrator && !onlineMachineId) {
                startError = 'No runner online'
            }
        }

        const latest = store.tasks.get(created.id) ?? created
        const task = toTask(latest)
        if (!task) {
            return c.json({ error: 'Created task could not be serialized' }, 500)
        }
        publish(buildHydratedTaskUpdatedEvent(store, latest, isReviewing))
        const response: ApplyCorrectionResponse = {
            target: input.target,
            task,
            started,
            ...(startError ? { startError } : {})
        }
        return c.json(response, 201)
    })

    return app
}
