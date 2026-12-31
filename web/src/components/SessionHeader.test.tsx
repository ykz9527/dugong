import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@/types/api'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { setActiveWorkspaceUserId } from '@/lib/activeWorkspaceUser'
import { ToastProvider, useToast } from '@/lib/toast-context'
import { resolveSessionHeaderMachineLabel, SessionHeader } from './SessionHeader'

afterEach(() => {
    cleanup()
    setActiveWorkspaceUserId(null)
    localStorage.clear()
})

function ToastMessages() {
    const { toasts } = useToast()
    return <>{toasts.map((toast) => <div key={toast.id}>{toast.title}: {toast.body}</div>)}</>
}

function baseSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 0,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: { flavor: 'codex', path: '/repo', host: 'machine' },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

function renderHeader(session: Session, extra?: { serviceTier?: string | null; titleSuggestionAvailable?: boolean }) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionHeader
                        session={session}
                        serviceTier={extra?.serviceTier}
                        titleSuggestionAvailable={extra?.titleSuggestionAvailable}
                        onBack={vi.fn()}
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function renderHeaderWithApi(session: Session, api: ApiClient) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionHeader session={session} onBack={vi.fn()} api={api} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('resolveSessionHeaderMachineLabel', () => {
    it('prefers cached/display labels, then host, then short machine id', () => {
        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: 'host.local', machineId: 'abc123456789' } }),
            { abc123456789: 'Workstation' }
        )).toBe('Workstation')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: 'host.local', machineId: 'abc123456789' } }),
            {}
        )).toBe('host.local')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: '', machineId: 'abc123456789' } }),
            {}
        )).toBe('abc12345')

        expect(resolveSessionHeaderMachineLabel(
            baseSession({ metadata: { flavor: 'cursor', path: '/r', host: '' } }),
            {}
        )).toBeNull()
    })
})

describe('SessionHeader', () => {
    it('does not offer manual Codex sync while the HAPI session is active', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            syncCodexSession: vi.fn()
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({
            active: true,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine', codexSessionId: 'codex-thread-1' }
        }), api)

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.queryByRole('menuitem', { name: /Sync Codex/ })).toBeNull()
    })

    it('keeps manual Codex sync available inside More tools for an inactive imported thread', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            syncCodexSession: vi.fn()
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({
            active: false,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine', codexSessionId: 'codex-thread-1' }
        }), api)

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(screen.getByTestId('session-menu-more-tools'))
        expect(screen.getByRole('menuitem', { name: /Sync Codex/ })).toBeInTheDocument()
    })

    it('hides title generation when the Hub does not advertise the capability', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] })
        } as unknown as ApiClient

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession()}
                            onBack={vi.fn()}
                            api={api}
                            titleSuggestionAvailable={false}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: /Rename/ }))

        expect(screen.queryByRole('button', { name: 'Generate' })).not.toBeInTheDocument()
    })

    it('manually syncs an inactive Pi session through its owning machine', async () => {
        const importPiSessions = vi.fn().mockResolvedValue({
            success: true,
            results: [{ piSessionId: 'pi-native-1', hapiSessionId: 'session-1', action: 'updated', appended: 2 }]
        })
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            importPiSessions
        } as unknown as import('@/api/client').ApiClient
        const queryClient = new QueryClient()
        const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined)
        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                active: false,
                                metadata: {
                                    flavor: 'pi',
                                    path: '/repo',
                                    host: 'machine',
                                    machineId: 'machine-1',
                                    piSessionId: 'pi-native-1'
                                }
                            })}
                            onBack={vi.fn()}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        fireEvent.click(screen.getByTestId('session-menu-more-tools'))
        fireEvent.click(screen.getByRole('menuitem', { name: /Sync Pi history/ }))

        await waitFor(() => expect(importPiSessions).toHaveBeenCalledWith({
            sessionIds: ['pi-native-1'],
            cwd: '/repo',
            machineId: 'machine-1'
        }))
        expect(invalidateQueries).toHaveBeenCalledTimes(3)
    })

    it('does not offer manual Pi sync while the HAPI session is active', () => {
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            importPiSessions: vi.fn()
        } as unknown as import('@/api/client').ApiClient
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                active: true,
                                metadata: { flavor: 'pi', path: '/repo', host: 'machine', machineId: 'machine-1', piSessionId: 'pi-native-1' }
                            })}
                            onBack={vi.fn()}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: /More/ }))
        expect(screen.queryByRole('menuitem', { name: /Sync Pi history/ })).toBeNull()
    })

    it('hides outline and terminal buttons in header when inactive and surfaces them when active', () => {
        const onToggleOutline = vi.fn()
        const onToggleTerminal = vi.fn()
        const { rerender } = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({ metadata: { flavor: 'agy', path: '/repo', host: 'machine' } })}
                            onBack={vi.fn()}
                            onToggleFiles={vi.fn()}
                            onToggleOutline={onToggleOutline}
                            outlineActive={false}
                            onToggleTerminal={onToggleTerminal}
                            terminalActive={false}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        expect(screen.getByRole('button', { name: 'Files' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'More actions' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /outline/i })).toBeNull()
        expect(screen.queryByRole('button', { name: /terminal/i })).toBeNull()

        // Both remain reachable via More -> More tools
        fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
        fireEvent.click(screen.getByTestId('session-menu-more-tools'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Open terminal' }))
        expect(onToggleTerminal).toHaveBeenCalledTimes(1)

        // When active, both surface directly in the header for one-click return to chat
        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({ metadata: { flavor: 'agy', path: '/repo', host: 'machine' } })}
                            onBack={vi.fn()}
                            onToggleFiles={vi.fn()}
                            onToggleOutline={onToggleOutline}
                            outlineActive={true}
                            onToggleTerminal={onToggleTerminal}
                            terminalActive={true}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        const outline = screen.getByRole('button', { name: 'Close outline' })
        expect(outline).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(outline)
        expect(onToggleOutline).toHaveBeenCalledTimes(1)

        const terminal = screen.getByRole('button', { name: 'Close terminal' })
        expect(terminal).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(terminal)
        expect(onToggleTerminal).toHaveBeenCalledTimes(2)
    })

    it('renders concise human-readable live statuses by default with zero engineering metadata noise', () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const { rerender } = renderHeader(baseSession({
            active: true,
            thinking: false,
            model: 'model-a',
            modelReasoningEffort: 'xhigh',
            serviceTier: 'priority',
            activeAt: Date.now() - 60_000,
        }))

        const status = screen.getByTestId('session-header-status')
        expect(status).toHaveAttribute('data-status', 'online')
        expect(status).toHaveTextContent('在线')
        expect(screen.queryByTestId('session-header-machine')).toBeNull()
        expect(screen.queryByTestId('session-header-age')).toBeNull()
        expect(screen.queryByTestId('session-header-reasoning')).toBeNull()
        expect(screen.queryByTestId('session-header-fast')).toBeNull()
        expect(screen.queryByLabelText('新功能')).toBeNull()

        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({ active: true, thinking: true })}
                            onBack={vi.fn()}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        expect(screen.getByTestId('session-header-status')).toHaveAttribute('data-status', 'thinking')
        expect(screen.getByTestId('session-header-status')).toHaveTextContent('正在处理…')

        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                active: true,
                                thinking: true,
                                agentState: { requests: { req1: { tool: 'Bash', arguments: {} } } } as Session['agentState'],
                            })}
                            onBack={vi.fn()}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        expect(screen.getByTestId('session-header-status')).toHaveAttribute('data-status', 'attention')
        expect(screen.getByTestId('session-header-status')).toHaveTextContent('等待你确认')

        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({ active: false })}
                            onBack={vi.fn()}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        expect(screen.getByTestId('session-header-status')).toHaveAttribute('data-status', 'offline')
        expect(screen.getByTestId('session-header-status')).toHaveTextContent('离线 / 已结束')
    })

    it('displays switching model status while a model change mutation is in flight', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const queryClient = new QueryClient()
        let resolveMutation!: () => void
        const deferred = new Promise<void>((resolve) => { resolveMutation = resolve })
        const mutationPromise = queryClient.getMutationCache().build(queryClient, {
            mutationKey: ['session-model', 'session-1'],
            mutationFn: () => deferred
        }).execute(undefined)

        try {
            render(
                <QueryClientProvider client={queryClient}>
                    <ToastProvider>
                        <I18nProvider>
                            <SessionHeader
                                session={baseSession({ active: true })}
                                onBack={vi.fn()}
                                api={null}
                            />
                        </I18nProvider>
                    </ToastProvider>
                </QueryClientProvider>
            )

            const status = screen.getByTestId('session-header-status')
            expect(status).toHaveAttribute('data-status', 'modelChanging')
            expect(status).toHaveTextContent('切换模型中…')
            expect(screen.getByTestId('session-header-model-changing')).toBeInTheDocument()
        } finally {
            resolveMutation()
            await mutationPromise
        }
    })

    it('shows an inherited catalog-default Fast tier when fastMode metadata is explicitly enabled', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ fastMode: true }))
        renderHeader(baseSession(), { serviceTier: 'priority' })
        expect(screen.getByTestId('session-header-fast')).toHaveTextContent('fast')
        expect(screen.queryByTestId('session-header-reasoning')).not.toBeInTheDocument()
    })

    it('shows Pi ordinary effort as reasoning metadata when reasoning metadata is explicitly enabled', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ reasoning: true }))
        renderHeader(baseSession({
            metadata: { flavor: 'pi', path: '/repo', host: 'machine' },
            modelReasoningEffort: null,
            effort: 'max'
        }))

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('reasoning max')
    })

    it('keeps model reasoning effort for Codex and hides ordinary effort for non-Pi flavors when enabled', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ reasoning: true }))
        const { rerender } = renderHeader(baseSession({
            modelReasoningEffort: 'xhigh',
            effort: 'max'
        }))

        expect(screen.getByTestId('session-header-reasoning')).toHaveTextContent('reasoning xhigh')

        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader
                            session={baseSession({
                                metadata: { flavor: 'claude', path: '/repo', host: 'machine' },
                                modelReasoningEffort: null,
                                effort: 'max'
                            })}
                            onBack={vi.fn()}
                            api={null}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        expect(screen.queryByTestId('session-header-reasoning')).not.toBeInTheDocument()
    })

    it('hides Pi reasoning metadata when the header reasoning setting is disabled', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ reasoning: false }))
        renderHeader(baseSession({
            metadata: { flavor: 'pi', path: '/repo', host: 'machine' },
            effort: 'max'
        }))

        expect(screen.queryByTestId('session-header-reasoning')).not.toBeInTheDocument()
    })

    it('shows machine label and relative last-active age when explicitly enabled in settings', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ machine: true, lastActive: true }))
        const fiveMinutesAgo = Date.now() - 5 * 60_000
        renderHeader(baseSession({
            activeAt: fiveMinutesAgo,
            updatedAt: fiveMinutesAgo,
            metadata: {
                flavor: 'cursor',
                path: '/home/heavygee/coding/hapi',
                host: 'oos-linux',
                machineId: 'machine-deadbeef'
            }
        }))

        expect(screen.getByTestId('session-header-machine')).toHaveTextContent(/oos-linux/)
        expect(screen.getByTestId('session-header-age')).toHaveTextContent(/5m ago|5分钟前/)
    })

    it('advances relative age on the minute tick without a session prop change when lastActive is enabled', () => {
        localStorage.setItem('hapi-session-header-metadata', JSON.stringify({ lastActive: true }))
        vi.useFakeTimers()
        const now = new Date('2026-07-29T16:00:00.000Z')
        vi.setSystemTime(now)

        try {
            renderHeader(baseSession({
                activeAt: now.getTime() - 30_000,
                updatedAt: now.getTime() - 30_000,
                metadata: { flavor: 'cursor', path: '/r', host: 'host.local' }
            }))

            expect(screen.getByTestId('session-header-age')).toHaveTextContent(/just now|刚刚/)

            act(() => {
                vi.advanceTimersByTime(60_000)
            })

            expect(screen.getByTestId('session-header-age')).toHaveTextContent(/1m ago|1分钟前/)
        } finally {
            vi.useRealTimers()
        }
    })

    it('anchors the action menu to the center of the More actions trigger', () => {
        renderHeader(baseSession())

        const moreButton = screen.getByTitle('More actions')
        const getBoundingClientRect = vi.spyOn(moreButton, 'getBoundingClientRect').mockReturnValue({
            bottom: 64,
            height: 32,
            left: 100,
            right: 132,
            top: 32,
            width: 32,
            x: 100,
            y: 32,
            toJSON: () => ({})
        } as DOMRect)

        try {
            fireEvent.click(moreButton)

            expect(screen.getByRole('menu').parentElement).toHaveStyle({ left: '116px' })
        } finally {
            getBoundingClientRect.mockRestore()
        }
    })

    it('toggles pin state from the header action menu', async () => {
        const setSessionPinMode = vi.fn().mockResolvedValue(undefined)
        const api = {
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            setSessionPinMode
        } as unknown as ApiClient
        const session: Session = {
            id: 'session-pin',
            namespace: 'default',
            seq: 0,
            createdAt: 0,
            updatedAt: 0,
            active: false,
            activeAt: 0,
            metadata: { flavor: 'codex', path: '/repo', host: 'machine' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            thinking: false,
            thinkingAt: 0,
            model: null,
            modelReasoningEffort: null,
            effort: null,
            serviceTier: null,
            pinned: false,
            globalPinned: false
        }

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={session} onBack={vi.fn()} api={api} />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByTestId('session-menu-more-tools'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin globally' }))

        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('session-pin', 'global'))
    })

    it('shows an error toast when toggling the pin fails', async () => {
        const api = {
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            setSessionPinMode: vi.fn().mockRejectedValue(new Error('Network unavailable'))
        } as unknown as ApiClient

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionHeader session={baseSession({ pinned: false })} onBack={vi.fn()} api={api} />
                        <ToastMessages />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('More actions'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Pin in project' }))

        expect(await screen.findByText('Could not update pin: Network unavailable')).toBeInTheDocument()
    })

    it('includes attention goals in the mobile task switcher badge without double-counting goal tasks', async () => {
        localStorage.setItem('hapi.activeWorkspaceUserId', 'u-pilot')
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            getWorkspaceUsers: vi.fn().mockResolvedValue({
                workspaceUsers: [{
                    id: 'u-pilot',
                    namespace: 'default',
                    name: 'Owner',
                    paths: ['/workspace/demo-app'],
                    pilot: true,
                    createdAt: 1,
                    updatedAt: 1
                }]
            }),
            getTasks: vi.fn().mockResolvedValue({
                tasks: [
                    {
                        id: 'lead-1',
                        title: 'Goal lead',
                        column: 'review',
                        workdir: '/workspace/demo-app',
                        currentSessionId: 'sess-lead',
                        archivedAt: null,
                        updatedAt: 5000
                    },
                    {
                        id: 'standalone-1',
                        title: 'Standalone review',
                        column: 'review',
                        workdir: '/workspace/demo-app',
                        currentSessionId: 'sess-other',
                        archivedAt: null,
                        updatedAt: 4000
                    }
                ],
                counts: {}
            }),
            getSessions: vi.fn().mockResolvedValue({
                sessions: [{
                    id: 'sess-lead',
                    active: true,
                    thinking: false,
                    pendingRequestsCount: 0,
                    updatedAt: 5000
                }]
            }),
            getTaskGoals: vi.fn().mockResolvedValue({
                goals: [{
                    id: 'goal-1',
                    namespace: 'default',
                    workspaceUserId: 'u-pilot',
                    title: 'Demo goal',
                    status: 'aligning',
                    pauseReason: null,
                    machineId: 'm-1',
                    workdir: '/workspace/demo-app',
                    isolation: 'worktree',
                    brief: null,
                    briefConfirmedAt: null,
                    pendingBrief: null,
                    grantLevel: 2,
                    leadTaskId: 'lead-1',
                    taskIds: [],
                    cardBudget: 12,
                    wakesToday: 0,
                    asks: [],
                    createdAt: 1,
                    updatedAt: 5000,
                    doneAt: null
                }]
            })
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({ id: 'session-active' }), api)

        const switcherButton = screen.getByRole('button', { name: 'Tasks' })
        await waitFor(() => {
            expect(switcherButton.textContent).toBe('2')
        })
    })

    it('adds open proactive assistant proposals to the mobile Tasks attention badge without adding buttons', async () => {
        setActiveWorkspaceUserId('u-pilot')
        const api = {
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getScratchlist: vi.fn().mockResolvedValue({ entries: [] }),
            getWorkspaceUsers: vi.fn().mockResolvedValue({
                workspaceUsers: [{
                    id: 'u-pilot',
                    namespace: 'default',
                    name: 'Owner',
                    paths: ['/workspace/demo-app'],
                    pilot: true,
                    createdAt: 1,
                    updatedAt: 1
                }]
            }),
            getTasks: vi.fn().mockResolvedValue({
                tasks: [{
                    id: 'standalone-1',
                    title: 'Standalone review',
                    column: 'review',
                    workdir: '/workspace/demo-app',
                    currentSessionId: 'sess-other',
                    archivedAt: null,
                    updatedAt: 4000
                }],
                counts: {}
            }),
            getSessions: vi.fn().mockResolvedValue({ sessions: [] }),
            getTaskGoals: vi.fn().mockResolvedValue({ goals: [] }),
            getAssistantProposals: vi.fn().mockResolvedValue({
                proposals: [
                    { id: 'p-1', status: 'open' },
                    { id: 'p-2', status: 'executed' }
                ]
            })
        } as unknown as ApiClient

        renderHeaderWithApi(baseSession({ id: 'session-active' }), api)

        const switcherButton = screen.getByRole('button', { name: 'Tasks' })
        await waitFor(() => {
            expect(switcherButton.textContent).toBe('2')
        })
    })
})
