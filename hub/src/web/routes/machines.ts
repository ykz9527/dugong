import {
    MACHINE_DISPLAY_NAME_MAX_LENGTH,
    MachineCreateDirectoryRequestSchema,
    MachineListDirectoryRequestSchema,
    MachinePathsExistsRequestSchema,
    MachineWorktreeCleanupRequestSchema,
    RenameMachineRequestSchema,
    SpawnSessionRequestSchema,
    toOfflineMachine
} from '@hapi/protocol'
import type { MachinesResponse } from '@hapi/protocol/apiTypes'
import { Hono } from 'hono'
import { RPC_TARGET_MISSING_ERROR_CODE } from '@hapi/protocol/rpcMethods'
import type { SyncEngine } from '../../sync/syncEngine'
import type { TaskWorktreeReaper } from '../../sync/taskWorktreeReaper'
import { RpcTargetMissingError } from '../../sync/rpcGateway'
import { isOwnedByWorkspaceUser } from '@hapi/protocol'
import type { WebAppEnv } from '../middleware/auth'
import { assertWorkdirAccess, getMemberAllowedRoots, isLockedMember, requireAdmin } from '../middleware/authz'
import { requireMachine } from './guards'

/** Longer gone than this, a machine is retired rather than down. */
const OFFLINE_LISTED_MS = 7 * 24 * 60 * 60 * 1000

export function createMachinesRoutes(
    getSyncEngine: () => SyncEngine | null,
    getTaskWorktreeReaper?: () => TaskWorktreeReaper | null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/machines', (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const namespace = c.get('namespace')
        const all = engine.getMachinesByNamespace(namespace)
        const response: MachinesResponse = {
            machines: all.filter((machine) => machine.active),
            offline: all
                .filter((machine) => !machine.active && machine.activeAt > Date.now() - OFFLINE_LISTED_MS)
                .map(toOfflineMachine)
        }
        return c.json(response)
    })

    app.get('/machines/worktrees', (c) => {
        const denied = requireAdmin(c, 'Only administrators can inspect machine worktrees')
        if (denied) return denied
        const reaper = getTaskWorktreeReaper?.()
        if (!reaper) {
            return c.json({ summaries: [], retainDays: 0 })
        }
        const namespace = c.get('namespace')
        return c.json({
            summaries: reaper.summarizeByMachine(namespace),
            retainDays: reaper.retainDays
        })
    })

    app.post('/machines/:id/worktrees/cleanup', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can clean up machine worktrees')
        if (denied) return denied
        const engine = getSyncEngine()
        const reaper = getTaskWorktreeReaper?.()
        if (!engine || !reaper) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const rawBody = await c.req.json().catch(() => ({}))
        const parsed = MachineWorktreeCleanupRequestSchema.safeParse(rawBody)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        if (parsed.data.force && (!parsed.data.taskIds || parsed.data.taskIds.length === 0)) {
            return c.json({ error: 'force cleanup requires explicit taskIds' }, 400)
        }

        const namespace = c.get('namespace')
        const result = await reaper.reclaimForMachine(machineId, namespace, {
            includeRecent: parsed.data.includeRecent ?? true,
            ...(parsed.data.taskIds ? { taskIds: parsed.data.taskIds } : {}),
            ...(parsed.data.force ? { force: true } : {}),
            ...(parsed.data.archive ? { archive: true } : {})
        })
        const summary = reaper.summarizeMachine(machineId, namespace)
        return c.json({ result, summary })
    })

    app.patch('/machines/:id', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can rename machines')
        if (denied) return denied
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = RenameMachineRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: displayName is required' }, 400)
        }

        // Trim first: a name is stored trimmed, so the ceiling applies to what
        // actually gets stored. An empty result clears the custom name.
        const displayName = parsed.data.displayName.trim()
        if (displayName.length > MACHINE_DISPLAY_NAME_MAX_LENGTH) {
            return c.json({ error: `displayName must be at most ${MACHINE_DISPLAY_NAME_MAX_LENGTH} characters` }, 400)
        }

        try {
            await engine.renameMachine(machineId, displayName)
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to rename machine'
            // Match the session rename contract: contention maps to 409.
            if (message.includes('concurrently') || message.includes('version')) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    app.post('/machines/:id/spawn', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SpawnSessionRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        const store = c.get('store')
        if (store) {
            const workdirDenied = assertWorkdirAccess(c, store, parsed.data.directory)
            if (workdirDenied) return workdirDenied
        }
        if (
            (parsed.data.agent === 'agy' || parsed.data.agent === 'dsh')
            && parsed.data.startingMode
            && parsed.data.startingMode !== 'remote'
        ) {
            return c.json({ error: `${parsed.data.agent.toUpperCase()} only supports remote mode` }, 400)
        }
        const startingMode = parsed.data.startingMode

        const result = await engine.spawnSession(
            machineId,
            parsed.data.directory,
            parsed.data.agent,
            parsed.data.model,
            parsed.data.modelReasoningEffort,
            parsed.data.yolo,
            parsed.data.sessionType,
            parsed.data.worktreeName,
            undefined, // resumeSessionId
            parsed.data.effort,
            parsed.data.permissionMode,
            parsed.data.serviceTier,
            undefined,
            parsed.data.collaborationMode,
            parsed.data.copilotAgentMode,
            startingMode
        )
        return c.json(result)
    })

    app.post('/machines/:id/list-directory', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = MachineListDirectoryRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        // Members can freely bind multiple workspace directories on their own account,
        // so directory browsing stays bounded by the runner's workspaceRoots fence when
        // configured, and fails closed to assigned workspace paths when workspaceRoots is empty
        // (while spawn/create-directory/tasks always remain strictly bounded by assigned paths).
        if (isLockedMember(c)) {
            const machineRoots = machine.metadata?.workspaceRoots ?? []
            if (machineRoots.length > 0) {
                if (!isOwnedByWorkspaceUser([parsed.data.path], machineRoots)) {
                    return c.json({ error: 'Directory is outside machine workspace roots' }, 403)
                }
            } else {
                const store = c.get('store')
                if (!store) {
                    return c.json({ error: 'Directory browsing requires configured workspace roots' }, 403)
                }
                const workdirDenied = assertWorkdirAccess(c, store, parsed.data.path)
                if (workdirDenied) return workdirDenied
            }
        }

        try {
            const result = await engine.listMachineDirectory(machineId, parsed.data.path, parsed.data.includeHidden)
            return c.json(result)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to list directory' }, 500)
        }
    })

    app.post('/machines/:id/create-directory', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = MachineCreateDirectoryRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        const store = c.get('store')
        if (store) {
            const workdirDenied = assertWorkdirAccess(c, store, parsed.data.path)
            if (workdirDenied) return workdirDenied
        }

        try {
            const result = await engine.createMachineDirectory(machineId, parsed.data.path)
            return c.json(result)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to create directory' }, 500)
        }
    })

    app.post('/machines/:id/paths/exists', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = MachinePathsExistsRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const store = c.get('store')
        const allowedRoots = store ? getMemberAllowedRoots(c, store) : null
        const uniquePaths = Array.from(new Set(parsed.data.paths.map((path) => path.trim()).filter(Boolean)))
            .filter((candidate) => allowedRoots === null || isOwnedByWorkspaceUser([candidate], allowedRoots))
        if (uniquePaths.length === 0) {
            return c.json({ exists: {} })
        }

        try {
            const exists = await engine.checkPathsExist(machineId, uniquePaths)
            return c.json({ exists })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to check paths' }, 500)
        }
    })

    app.get('/machines/:id/agy-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        try {
            const result = await engine.listAgyModelsForMachine(machineId)
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Agy models'
            }, 500)
        }
    })

    app.get('/machines/:id/pi-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        try {
            const result = await engine.listPiModelsForMachine(machineId)
            return c.json(result)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Pi models'
            }, 500)
        }
    })

    app.get('/machines/:id/claude-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        try {
            return c.json(await engine.listClaudeModelsForMachine(machineId))
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Claude models'
            }, 500)
        }
    })

    app.get('/machines/:id/codex-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        try {
            const result = await engine.listCodexModelsForMachine(machineId)
            return c.json(result)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Codex models'
            }, 500)
        }
    })

    app.get('/machines/:id/opencode-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const cwd = (c.req.query('cwd') ?? '').trim()
        if (!cwd) {
            return c.json({ success: false, error: 'cwd query parameter is required' }, 400)
        }

        try {
            const result = await engine.listOpencodeModelsForCwd(machineId, cwd)
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list OpenCode models'
            }, 500)
        }
    })

    app.get('/machines/:id/grok-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) return machine

        const cwd = (c.req.query('cwd') ?? '').trim()
        if (!cwd) {
            return c.json({ success: false, error: 'cwd query parameter is required' }, 400)
        }

        try {
            return c.json(await engine.listGrokModelsForCwd(machineId, cwd))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Grok models'
            }, 500)
        }
    })

    app.get('/machines/:id/copilot-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) return machine

        const cwd = (c.req.query('cwd') ?? '').trim()
        if (!cwd) {
            return c.json({ success: false, error: 'cwd query parameter is required' }, 400)
        }

        try {
            return c.json(await engine.listCopilotModelsForCwd(machineId, cwd))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Copilot models'
            }, 500)
        }
    })

    app.get('/machines/:id/cursor-models', async (c) => {
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ success: false, error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        try {
            const result = await engine.listCursorModelsForMachine(machineId)
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Cursor models'
            }, 500)
        }
    })

    app.post('/machines/:id/restart-runner', async (c) => {
        const denied = requireAdmin(c, 'Only administrators can restart runners')
        if (denied) return denied
        const engine = getSyncEngine()
        if (!engine) {
            return c.json({ error: 'Not connected' }, 503)
        }

        const machineId = c.req.param('id')
        const machine = requireMachine(c, engine, machineId)
        if (machine instanceof Response) {
            return machine
        }

        const result = await engine.restartMachineRunner(machineId, c.get('namespace'))
        if (result.type === 'error') {
            const status = result.code === 'machine_not_found' ? 404
                : result.code === 'machine_offline' ? 503
                    : 502
            return c.json({ error: result.message, code: result.code }, status)
        }
        return c.json({ message: result.message })
    })

    return app
}
