// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CREATABLE_AGENT_FLAVORS } from '@hapi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { MarkCorrectionDialog, type MarkCorrectionRequest } from './MarkCorrectionDialog'

afterEach(() => {
    cleanup()
})

function renderDialog(options: {
    suggestImpl?: ApiClient['suggestCorrection']
    applyImpl?: ApiClient['applyCorrection']
    deleteMemoryImpl?: ApiClient['deleteAssistantMemory']
    getMachinesImpl?: ApiClient['getMachines']
    request?: MarkCorrectionRequest
    fueStatus?: 'unseen' | 'engaging' | 'acknowledged'
    onApplied?: (req: MarkCorrectionRequest) => void
} = {}) {
    const suggestCorrection = options.suggestImpl ?? vi.fn(async () => ({
        workdir: '/home/kzz/dugong',
        suggestion: {
            target: 'lint' as const,
            reason: 'Color literals are mechanically checkable with ast-grep.',
            title: 'Ban rgba literals in components',
            description: 'Use DESIGN.md CSS tokens instead of rgba.',
            content: 'Add an ast-grep rule forbidding rgba() literals in web/src/components.',
            source: 'model' as const,
            model: 'gemini-4-carbon-low'
        }
    }))
    const applyCorrection = options.applyImpl ?? vi.fn(async (payload) => {
        if (payload.target === 'memory') {
            return {
                target: 'memory' as const,
                memory: {
                    id: 'mem-1',
                    namespace: 'default',
                    workspaceUserId: 'u-kzz',
                    scope: payload.memoryScope === 'user' ? 'user' as const : 'repo' as const,
                    scopeRef: payload.memoryScope === 'user' ? 'u-kzz' : '/home/kzz/dugong',
                    name: payload.title,
                    description: payload.description,
                    type: 'feedback' as const,
                    body: payload.content,
                    createdBy: 'human' as const,
                    lastEditedBy: 'human' as const,
                    source: { sessionId: 's-1', messageSeq: null },
                    previous: null,
                    createdAt: 1,
                    updatedAt: 1
                }
            }
        }
        return {
            target: payload.target,
            started: true,
            task: {
                id: 't-new',
                namespace: 'default',
                title: payload.title,
                prompt: payload.content,
                column: 'running' as const,
                machineId: 'm-1',
                workdir: '/home/kzz/dugong',
                isolation: 'worktree' as const,
                worktreeName: null,
                baseRef: null,
                branch: null,
                worktreePath: null,
                spawn: { flavor: 'claude' as const },
                currentSessionId: null,
                lastRunId: null,
                lastRunStatus: null,
                lastError: null,
                pullRequest: null,
                archivedAt: null,
                createdAt: 1,
                updatedAt: 1,
                seq: 1
            }
        }
    })
    const deleteAssistantMemory = options.deleteMemoryImpl ?? vi.fn(async () => {})
    const onDismissFue = vi.fn()
    const onApplied = options.onApplied ?? vi.fn()
    const onClose = vi.fn()

    const api = {
        suggestCorrection,
        applyCorrection,
        deleteAssistantMemory,
        ...(options.getMachinesImpl ? { getMachines: options.getMachinesImpl } : {})
    } as unknown as ApiClient

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const result = render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <MarkCorrectionDialog
                    api={api}
                    workspaceUserId="u-kzz"
                    sessionId="s-1"
                    request={options.request ?? { text: 'Do not write rgba in components; use DESIGN.md tokens.', messageId: 'm-9' }}
                    fueStatus={options.fueStatus ?? 'engaging'}
                    onDismissFue={onDismissFue}
                    onApplied={onApplied}
                    onClose={onClose}
                />
            </I18nProvider>
        </QueryClientProvider>
    )

    return { ...result, suggestCorrection, applyCorrection, deleteAssistantMemory, onDismissFue, onApplied, onClose }
}

describe('MarkCorrectionDialog', () => {
    it('loads model suggestion into compact preview, allows FUE dismiss + optional edit toggle, and creates a backlog card', async () => {
        const { applyCorrection, onDismissFue } = renderDialog()

        await waitFor(() => expect(screen.getByText(/Suggested by gemini-4-carbon-low/)).toBeTruthy())
        expect(screen.getByText(/Recommended/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
        // Compact preview shows distilled title/content while keeping inputs folded by default.
        expect(screen.getByTestId('correction-preview')).toBeTruthy()
        expect(screen.getByText('Ban rgba literals in components')).toBeTruthy()
        expect(screen.queryByTestId('correction-editor')).toBeNull()

        fireEvent.click(screen.getByTestId('correction-toggle-editor'))
        expect(screen.getByTestId('correction-editor')).toBeTruthy()
        expect((screen.getByDisplayValue('Ban rgba literals in components') as HTMLInputElement)).toBeTruthy()

        // Affirmative FUE dismiss button works cleanly.
        fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
        expect(onDismissFue).toHaveBeenCalledTimes(1)

        fireEvent.click(screen.getByRole('button', { name: 'Save & open PR' }))
        await waitFor(() => expect(applyCorrection).toHaveBeenCalledWith(expect.objectContaining({
            workspaceUserId: 'u-kzz',
            sessionId: 's-1',
            target: 'lint',
            title: 'Ban rgba literals in components'
        })))
        await waitFor(() => expect(screen.getByText(/Running in background to open a PR for "Ban rgba literals in components"/)).toBeTruthy())
    })

    it('auto-opens editor on fallback, saves assistant memory, and supports one-click undo', async () => {
        const { applyCorrection, deleteAssistantMemory } = renderDialog({
            suggestImpl: vi.fn(async () => { throw new Error('runner offline') }) as unknown as ApiClient['suggestCorrection'],
            fueStatus: 'acknowledged'
        })

        await waitFor(() => expect(screen.getByText('Model suggestion unavailable — pick a tier manually.')).toBeTruthy())
        expect(screen.getByTestId('correction-editor')).toBeTruthy()
        fireEvent.click(screen.getByTestId('correction-target-memory'))
        fireEvent.click(screen.getByRole('button', { name: 'Save to memory' }))

        await waitFor(() => expect(applyCorrection).toHaveBeenCalledWith(expect.objectContaining({
            target: 'memory'
        })))
        await waitFor(() => expect(screen.getByText(/Saved to assistant memory:/)).toBeTruthy())

        fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
        await waitFor(() => expect(deleteAssistantMemory).toHaveBeenCalledWith('mem-1'))
        await waitFor(() => expect(screen.getByText('Memory removed.')).toBeTruthy())
    })

    it('holds submit while fast model denoises unless user edits manually, and notifies onApplied', async () => {
        let resolveSuggest!: (value: Awaited<ReturnType<ApiClient['suggestCorrection']>>) => void
        const suggestImpl = vi.fn(() => new Promise<Awaited<ReturnType<ApiClient['suggestCorrection']>>>((resolve) => {
            resolveSuggest = resolve
        })) as unknown as ApiClient['suggestCorrection']

        const { onApplied } = renderDialog({ suggestImpl, fueStatus: 'acknowledged' })
        const submitBtn = screen.getByRole('button', { name: 'Save to memory' }) as HTMLButtonElement
        expect(submitBtn.disabled).toBe(true)

        resolveSuggest({
            workdir: '/home/kzz/yk',
            suggestion: {
                target: 'memory',
                reason: 'Workspace preference for experiment outputs.',
                title: 'Store experiment outputs under /mnt',
                description: 'Keep /home/fdse/yk untouched; write outputs to /mnt/yk-pro-taskflow/.',
                content: 'Write experiment outputs to /mnt/yk-pro-taskflow/ instead of editing /home/fdse/yk.',
                source: 'model',
                model: 'fast-model'
            }
        })

        await waitFor(() => expect(submitBtn.disabled).toBe(false))
        fireEvent.click(submitBtn)
        await waitFor(() => expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm-9' })))
    })

    it('pre-selects refining an existing synced skill when recommended and submits skillRepoId + skillName', async () => {
        const suggestImpl = vi.fn(async () => ({
            workdir: '/home/kzz/yk',
            skillRepos: [{ id: 'repo-deck', name: 'deck-toolkit', scope: 'user' as const, writable: true }],
            skills: [{
                name: 'slide-review',
                description: 'Review slide density',
                repoId: 'repo-deck',
                repoName: 'deck-toolkit',
                source: 'personal' as const,
                relativePath: 'skills/slide-review/SKILL.md'
            }],
            suggestion: {
                target: 'skill' as const,
                reason: 'Refines existing slide-review workflow',
                title: 'Cap bullets in slide-review',
                description: 'Keep slides under 3 bullets.',
                content: 'Enforce <= 3 bullets per slide in slide-review.',
                source: 'model' as const,
                model: 'fast-model',
                skillAction: 'refine' as const,
                skillName: 'slide-review',
                skillRepoId: 'repo-deck'
            }
        })) as unknown as ApiClient['suggestCorrection']

        const { applyCorrection } = renderDialog({ suggestImpl, fueStatus: 'acknowledged' })
        const select = await screen.findByTestId('correction-skill-destination') as HTMLSelectElement
        expect(select.value).toBe('skill:repo-deck:slide-review')

        fireEvent.click(screen.getByRole('button', { name: 'Refine & open PR' }))
        await waitFor(() => expect(applyCorrection).toHaveBeenCalledWith(expect.objectContaining({
            target: 'skill',
            skillRepoId: 'repo-deck',
            skillName: 'slide-review',
            start: true
        })))
    })

    it('defaults lint/rule/skill to start: true when a machine is online and offers Save to backlog (start: false)', async () => {
        const getMachinesImpl = vi.fn(async () => ({
            machines: [{ id: 'box-1', active: true, metadata: { host: 'demo-box' } }],
            offline: []
        })) as unknown as ApiClient['getMachines']

        const { applyCorrection } = renderDialog({
            getMachinesImpl,
            fueStatus: 'acknowledged',
            applyImpl: vi.fn(async (payload) => ({
                target: payload.target as 'lint',
                started: payload.start !== false,
                task: {
                    id: 't-backlog',
                    namespace: 'default',
                    title: payload.title,
                    prompt: payload.content,
                    column: payload.start === false ? 'backlog' as const : 'running' as const,
                    machineId: 'box-1',
                    workdir: '/workspace/demo-app',
                    isolation: 'worktree' as const,
                    worktreeName: null,
                    baseRef: null,
                    branch: null,
                    worktreePath: null,
                    spawn: { flavor: CREATABLE_AGENT_FLAVORS[0] },
                    currentSessionId: null,
                    lastRunId: null,
                    lastRunStatus: null,
                    lastError: null,
                    pullRequest: null,
                    archivedAt: null,
                    createdAt: 1,
                    updatedAt: 1,
                    seq: 1
                }
            })) as unknown as ApiClient['applyCorrection']
        })

        await waitFor(() => expect(screen.getByTestId('correction-submit-backlog')).toBeTruthy())
        fireEvent.click(screen.getByTestId('correction-submit-backlog'))
        await waitFor(() => expect(applyCorrection).toHaveBeenCalledWith(expect.objectContaining({
            target: 'lint',
            start: false
        })))
        await waitFor(() => expect(screen.getByText(/Recorded "Ban rgba literals in components"/)).toBeTruthy())
    })

    it('degrades to Save to backlog (start: false) when no machines are online, and upgrades memory suggestions to rule when preferRuleUpgrade is set', async () => {
        const getMachinesImpl = vi.fn(async () => ({
            machines: [{ id: 'box-1', active: false, metadata: { host: 'demo-box' } }],
            offline: []
        })) as unknown as ApiClient['getMachines']
        const suggestImpl = vi.fn(async () => ({
            workdir: '/workspace/demo-app',
            suggestion: {
                target: 'memory' as const,
                reason: 'Long-term repo habit.',
                title: 'Always run typecheck',
                description: 'Run bun typecheck before pushing.',
                content: 'Always run bun typecheck before opening a PR.',
                source: 'model' as const,
                model: 'fast-model'
            }
        })) as unknown as ApiClient['suggestCorrection']

        const { applyCorrection } = renderDialog({
            getMachinesImpl,
            suggestImpl,
            fueStatus: 'acknowledged',
            request: {
                text: 'Always run bun typecheck before opening a PR.',
                messageId: 'm-upgrade',
                preferRuleUpgrade: true
            }
        })

        await waitFor(() => expect(screen.getByTestId('correction-offline-hint')).toBeTruthy())
        expect(screen.queryByTestId('correction-submit-backlog')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Save to backlog' }))
        await waitFor(() => expect(applyCorrection).toHaveBeenCalledWith(expect.objectContaining({
            target: 'rule',
            start: false
        })))
    })
})
