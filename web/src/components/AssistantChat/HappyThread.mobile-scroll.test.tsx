import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, type PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { OlderLoadOutcome } from '@/lib/message-window-store'

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: [] })
}))

vi.mock('@assistant-ui/react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@assistant-ui/react')>()
    return {
        ...actual,
        useAuiState: (selector: (state: unknown) => unknown) => selector({
            thread: { extras: undefined }
        }),
        unstable_useThreadMessageIds: () => [],
        ThreadPrimitive: {
            ...actual.ThreadPrimitive,
            Root: ({ children, className }: PropsWithChildren<{ className?: string }>) => (
                <div className={className}>{children}</div>
            ),
            Viewport: ({ children }: PropsWithChildren) => children,
            Messages: () => null
        }
    }
})

import { HappyThread } from '@/components/AssistantChat/HappyThread'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'

const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')

function renderThread(onViewModeChange = vi.fn()) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    const renderHappyThread = (forceScrollToken: number) => (
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <HappyThread
                    api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                    session={{ metadata: {} } as Session}
                    sessionId="mobile-scroll-session"
                    metadata={null}
                    disabled={false}
                    onRefresh={vi.fn()}
                    onViewModeChange={onViewModeChange}
                    isSyncingTail={false}
                    messagesWarning={null}
                    hasMoreMessages={false}
                    isLoadingMoreMessages={false}
                    onLoadMore={vi.fn().mockResolvedValue({ status: 'exhausted' })}
                    onCancelLoadMore={vi.fn()}
                    unseenCount={0}
                    rawMessagesCount={1}
                    normalizedMessagesCount={1}
                    messagesVersion={1}
                    historyVersion={0}
                    forceScrollToken={forceScrollToken}
                    outlineOpen={false}
                    outlineItems={[]}
                    onOutlineOpenChange={vi.fn()}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
    const result = render(renderHappyThread(0))
    const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')
    if (!viewport) {
        throw new Error('Chat viewport was not rendered')
    }
    Object.defineProperties(viewport, {
        scrollHeight: { configurable: true, value: 1_232 },
        clientHeight: { configurable: true, value: 530 }
    })
    act(() => {
        vi.advanceTimersByTime(0)
    })
    return {
        ...result,
        viewport,
        onViewModeChange,
        rerenderThread: (forceScrollToken: number) => result.rerender(renderHappyThread(forceScrollToken))
    }
}

beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        writable: true,
        value(this: HTMLElement, options: ScrollToOptions | number, y?: number) {
            const requestedTop = typeof options === 'number' ? y ?? 0 : options.top ?? 0
            const maxScrollTop = Math.max(0, this.scrollHeight - this.clientHeight)
            this.scrollTop = Math.min(Math.max(0, requestedTop), maxScrollTop)
        }
    })
})

afterEach(() => {
    cleanup()
    vi.clearAllTimers()
    vi.useRealTimers()
    if (originalScrollTo) {
        Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo)
    } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
    }
})

describe('mobile initial scroll settling', () => {
    it('does not snap back after pointer cancellation ends a touch swipe', () => {
        const { viewport, onViewModeChange } = renderThread()
        expect(viewport.scrollTop).toBe(702)

        const pointerDown = new Event('pointerdown', { bubbles: true })
        Object.defineProperties(pointerDown, {
            button: { value: 0 },
            pointerType: { value: 'touch' }
        })
        fireEvent(viewport, pointerDown)
        const pointerCancel = new Event('pointercancel', { bubbles: true })
        Object.defineProperty(pointerCancel, 'pointerType', { value: 'touch' })
        fireEvent(viewport, pointerCancel)

        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(520)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('keeps settling for non-explicit non-zero layout movement', () => {
        const { viewport, onViewModeChange } = renderThread()

        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('does not snap back after a window-captured native scrollbar drag', () => {
        const { viewport, onViewModeChange } = renderThread()
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 600
        } as DOMRect)

        fireEvent.mouseDown(window, { button: 0, clientX: 319, clientY: 200 })
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        fireEvent.mouseUp(window)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(520)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')
    })

    it('ignores captured mouse input outside the chat viewport', () => {
        const { viewport, onViewModeChange } = renderThread()
        vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 320,
            bottom: 600
        } as DOMRect)

        fireEvent.mouseDown(window, { button: 0, clientX: 400, clientY: 200 })
        viewport.scrollTop = 520
        fireEvent.scroll(viewport)
        fireEvent.mouseUp(window)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })

    it('keeps settling after the runtime resets the viewport to the exact top', () => {
        const { viewport, onViewModeChange } = renderThread()

        viewport.scrollTop = 0
        fireEvent.scroll(viewport)
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        expect(viewport.scrollTop).toBe(702)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

describe('explicit tail scrolling', () => {
    it('stays in tail mode through smooth-scroll progress and content growth', () => {
        const { viewport, onViewModeChange, rerenderThread } = renderThread()
        act(() => {
            vi.advanceTimersByTime(1_800)
        })

        viewport.scrollTop = 400
        fireEvent.scroll(viewport)
        expect(onViewModeChange).toHaveBeenLastCalledWith('history')

        Object.defineProperty(viewport, 'scrollTo', {
            configurable: true,
            value: vi.fn()
        })
        onViewModeChange.mockClear()
        rerenderThread(1)
        expect(onViewModeChange).toHaveBeenLastCalledWith('tail')

        viewport.scrollTop = 500
        fireEvent.scroll(viewport)
        Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1_400 })
        viewport.scrollTop = 650
        fireEvent.scroll(viewport)

        expect(onViewModeChange).not.toHaveBeenCalledWith('history')

        viewport.scrollTop = 870
        fireEvent.scroll(viewport)
        expect(onViewModeChange).not.toHaveBeenCalledWith('history')
    })
})

describe('underfilled initial viewport backfill', () => {
    it('backfills immediately without waiting 1.8s and keeps the viewport pinned to the bottom', async () => {
        let viewportScrollHeight = 240
        const viewportClientHeight = 660
        const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
        const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? viewportClientHeight : 0
            }
        })
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? viewportScrollHeight : 0
            }
        })

        try {
            const queryClient = new QueryClient({
                defaultOptions: { queries: { retry: false } }
            })
            const onViewModeChange = vi.fn()
            let resolveLoad!: (value: OlderLoadOutcome) => void
            let capturedOnBeforeApply: ((historyVersion: number) => boolean) | undefined
            const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
                capturedOnBeforeApply = onBeforeApply
                return new Promise<OlderLoadOutcome>((resolve) => {
                    resolveLoad = resolve
                })
            })

            const renderWithState = (historyVersion: number, hasMoreMessages: boolean) => (
                <QueryClientProvider client={queryClient}>
                    <I18nProvider>
                        <HappyThread
                            api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                            session={{ metadata: {} } as Session}
                            sessionId="underfilled-session"
                            metadata={null}
                            disabled={false}
                            onRefresh={vi.fn()}
                            onViewModeChange={onViewModeChange}
                            isSyncingTail={false}
                            messagesWarning={null}
                            hasMoreMessages={hasMoreMessages}
                            isLoadingMoreMessages={false}
                            onLoadMore={onLoadMore}
                            onCancelLoadMore={vi.fn()}
                            unseenCount={0}
                            rawMessagesCount={30}
                            normalizedMessagesCount={1}
                            messagesVersion={1 + historyVersion}
                            historyVersion={historyVersion}
                            forceScrollToken={0}
                            outlineOpen={false}
                            outlineItems={[]}
                            onOutlineOpenChange={vi.fn()}
                        />
                    </I18nProvider>
                </QueryClientProvider>
            )

            const result = render(renderWithState(0, true))
            const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')!

            // Must fire immediately on mount without waiting for the 1800ms settling window.
            expect(onLoadMore).toHaveBeenCalledTimes(1)

            // Apply the older page (viewport grows past clientHeight).
            expect(capturedOnBeforeApply?.(1)).toBe(true)
            viewportScrollHeight = 1_400
            await act(async () => {
                resolveLoad({ kind: 'applied', historyVersion: 1, hasMore: false, addedRenderableCount: 40 })
                await Promise.resolve()
            })
            result.rerender(renderWithState(1, false))

            // Stay pinned to the bottom (1400 - 660 = 740), not anchored to the top of the short turn.
            expect(viewport.scrollTop).toBe(740)
            expect(onViewModeChange).not.toHaveBeenCalledWith('history')
        } finally {
            if (origClientHeight) {
                Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
            }
            if (origScrollHeight) {
                Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
            }
        }
    })

    it('cancels an active older-page load on unmount so StrictMode remounts complete backfill', async () => {
        const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
        const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? 660 : 0
            }
        })
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? 240 : 0
            }
        })

        try {
            const queryClient = new QueryClient({
                defaultOptions: { queries: { retry: false } }
            })
            // Simulate external message-window-store isLoadingMore busy flag.
            let storeLoadingMore = false
            const callbacks: Array<((historyVersion: number) => boolean) | undefined> = []
            const onCancelLoadMore = vi.fn(() => {
                storeLoadingMore = false
            })
            const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
                if (storeLoadingMore) {
                    return Promise.resolve<OlderLoadOutcome>({ kind: 'stopped', reason: 'busy' })
                }
                storeLoadingMore = true
                callbacks.push(onBeforeApply)
                return new Promise<OlderLoadOutcome>(() => {})
            })

            render(
                <StrictMode>
                    <QueryClientProvider client={queryClient}>
                        <I18nProvider>
                            <HappyThread
                                api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                                session={{ metadata: {} } as Session}
                                sessionId="strict-underfilled-session"
                                metadata={null}
                                disabled={false}
                                onRefresh={vi.fn()}
                                onViewModeChange={vi.fn()}
                                isSyncingTail={false}
                                messagesWarning={null}
                                hasMoreMessages={true}
                                isLoadingMoreMessages={false}
                                onLoadMore={onLoadMore}
                                onCancelLoadMore={onCancelLoadMore}
                                unseenCount={0}
                                rawMessagesCount={30}
                                normalizedMessagesCount={1}
                                messagesVersion={1}
                                historyVersion={0}
                                forceScrollToken={0}
                                outlineOpen={false}
                                outlineItems={[]}
                                onOutlineOpenChange={vi.fn()}
                            />
                        </I18nProvider>
                    </QueryClientProvider>
                </StrictMode>
            )

            // StrictMode mount 1 -> cleanup cancels mount 1 -> mount 2 starts cleanly without hitting 'busy'.
            expect(onCancelLoadMore).toHaveBeenCalledTimes(1)
            expect(onLoadMore).toHaveBeenCalledTimes(2)
            expect(callbacks).toHaveLength(2)
            // Mount 1's callback is invalidated; mount 2's callback is accepted.
            expect(callbacks[0]?.(1)).toBe(false)
            expect(callbacks[1]?.(1)).toBe(true)
        } finally {
            if (origClientHeight) {
                Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
            }
            if (origScrollHeight) {
                Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
            }
        }
    })

    it('chains a second backfill page automatically when page 1 still leaves the viewport underfilled', async () => {
        let viewportScrollHeight = 44
        const viewportClientHeight = 750
        const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
        const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? viewportClientHeight : 0
            }
        })
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? viewportScrollHeight : 0
            }
        })

        try {
            const queryClient = new QueryClient({
                defaultOptions: { queries: { retry: false } }
            })
            const onViewModeChange = vi.fn()
            const resolvers: Array<(value: OlderLoadOutcome) => void> = []
            const beforeApplyCallbacks: Array<((historyVersion: number) => boolean) | undefined> = []
            const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
                beforeApplyCallbacks.push(onBeforeApply)
                return new Promise<OlderLoadOutcome>((resolve) => {
                    resolvers.push(resolve)
                })
            })

            const renderWithState = (historyVersion: number, hasMoreMessages: boolean, isLoadingMoreMessages: boolean) => (
                <QueryClientProvider client={queryClient}>
                    <I18nProvider>
                        <HappyThread
                            api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                            session={{ metadata: {} } as Session}
                            sessionId="multi-page-underfill-session"
                            metadata={null}
                            disabled={false}
                            onRefresh={vi.fn()}
                            onViewModeChange={onViewModeChange}
                            isSyncingTail={false}
                            messagesWarning={null}
                            hasMoreMessages={hasMoreMessages}
                            isLoadingMoreMessages={isLoadingMoreMessages}
                            onLoadMore={onLoadMore}
                            onCancelLoadMore={vi.fn()}
                            unseenCount={0}
                            rawMessagesCount={30 + historyVersion * 200}
                            normalizedMessagesCount={1 + historyVersion}
                            messagesVersion={1 + historyVersion}
                            historyVersion={historyVersion}
                            forceScrollToken={0}
                            outlineOpen={false}
                            outlineItems={[]}
                            onOutlineOpenChange={vi.fn()}
                        />
                    </I18nProvider>
                </QueryClientProvider>
            )

            const result = render(renderWithState(0, true, false))
            const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')!

            // Page 1 starts immediately on mount.
            expect(onLoadMore).toHaveBeenCalledTimes(1)

            // Simulate page 1 taking >150ms so isLoadingMoreMessages flipped true before finishing.
            result.rerender(renderWithState(0, true, true))

            // Page 1 applies 200 more tool rows inside the same 44px collapsed group (still underfilled!).
            expect(beforeApplyCallbacks[0]?.(1)).toBe(true)
            await act(async () => {
                resolvers[0]({ kind: 'applied', historyVersion: 1, hasMore: true, addedRenderableCount: 200 })
                await Promise.resolve()
            })
            result.rerender(renderWithState(1, true, false))

            // Because viewport is still 44px <= 750px and hasMore is true, page 2 must chain immediately without user scroll!
            expect(onLoadMore).toHaveBeenCalledTimes(2)

            // Page 2 brings in earlier conversation turns and overflows the viewport.
            expect(beforeApplyCallbacks[1]?.(2)).toBe(true)
            viewportScrollHeight = 1_600
            await act(async () => {
                resolvers[1]({ kind: 'applied', historyVersion: 2, hasMore: true, addedRenderableCount: 112 })
                await Promise.resolve()
            })
            result.rerender(renderWithState(2, true, false))

            // Viewport is now filled -> stops chaining (no page 3) and stays pinned at bottom (1600 - 750 = 850).
            expect(onLoadMore).toHaveBeenCalledTimes(2)
            expect(viewport.scrollTop).toBe(850)
            expect(onViewModeChange).not.toHaveBeenCalledWith('history')
        } finally {
            if (origClientHeight) {
                Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
            }
            if (origScrollHeight) {
                Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
            }
        }
    })

    it('enters history mode when the user scrolls up manually in an underfilled viewport', async () => {
        let viewportScrollHeight = 44
        const viewportClientHeight = 750
        const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
        const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? viewportClientHeight : 0
            }
        })
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('chat-scroll-y') ? viewportScrollHeight : 0
            }
        })

        try {
            const queryClient = new QueryClient({
                defaultOptions: { queries: { retry: false } }
            })
            const onViewModeChange = vi.fn()
            const resolvers: Array<(value: OlderLoadOutcome) => void> = []
            const beforeApplyCallbacks: Array<((historyVersion: number) => boolean) | undefined> = []
            const onLoadMore = vi.fn((onBeforeApply?: (historyVersion: number) => boolean) => {
                beforeApplyCallbacks.push(onBeforeApply)
                return new Promise<OlderLoadOutcome>((resolve) => {
                    resolvers.push(resolve)
                })
            })

            const renderWithState = (historyVersion: number, isLoadingMoreMessages: boolean) => (
                <QueryClientProvider client={queryClient}>
                    <I18nProvider>
                        <HappyThread
                            api={{ getHubSettings: vi.fn().mockResolvedValue({ sessionSummaryContract: false, sessionSummaryInChat: false }) } as unknown as ApiClient}
                            session={{ metadata: {} } as Session}
                            sessionId="manual-scroll-underfilled-session"
                            metadata={null}
                            disabled={false}
                            onRefresh={vi.fn()}
                            onViewModeChange={onViewModeChange}
                            isSyncingTail={false}
                            messagesWarning={null}
                            hasMoreMessages={true}
                            isLoadingMoreMessages={isLoadingMoreMessages}
                            onLoadMore={onLoadMore}
                            onCancelLoadMore={vi.fn()}
                            unseenCount={0}
                            rawMessagesCount={30 + historyVersion * 200}
                            normalizedMessagesCount={1 + historyVersion}
                            messagesVersion={1 + historyVersion}
                            historyVersion={historyVersion}
                            forceScrollToken={0}
                            outlineOpen={false}
                            outlineItems={[]}
                            onOutlineOpenChange={vi.fn()}
                        />
                    </I18nProvider>
                </QueryClientProvider>
            )

            const result = render(renderWithState(0, false))
            const viewport = result.container.querySelector<HTMLElement>('.chat-scroll-y')!

            // Exhaust the 3 automatic underfill coverage pages while still underfilled (44px <= 750px).
            for (let page = 1; page <= 3; page += 1) {
                expect(onLoadMore).toHaveBeenCalledTimes(page)
                expect(beforeApplyCallbacks[page - 1]?.(page)).toBe(true)
                await act(async () => {
                    resolvers[page - 1]({ kind: 'applied', historyVersion: page, hasMore: true, addedRenderableCount: 200 })
                    await Promise.resolve()
                })
                result.rerender(renderWithState(page, false))
            }

            // Automatic underfill stays in tail mode and stops at the cap.
            expect(onLoadMore).toHaveBeenCalledTimes(3)
            expect(onViewModeChange).not.toHaveBeenCalledWith('history')

            // User manually wheels up while the viewport is still underfilled (no native scroll event fires).
            fireEvent.wheel(viewport, { deltaY: -120 })
            expect(onLoadMore).toHaveBeenCalledTimes(4)
            expect(onViewModeChange).toHaveBeenLastCalledWith('history')

            // Page 4 fills the viewport and restores scroll position near the bottom.
            expect(beforeApplyCallbacks[3]?.(4)).toBe(true)
            viewportScrollHeight = 1_600
            await act(async () => {
                resolvers[3]({ kind: 'applied', historyVersion: 4, hasMore: true, addedRenderableCount: 200 })
                await Promise.resolve()
            })
            result.rerender(renderWithState(4, false))
            // A resulting browser scroll event at the restored bottom offset must not snap back to tail mode.
            viewport.scrollTop = 850
            fireEvent.scroll(viewport)

            expect(onViewModeChange).toHaveBeenLastCalledWith('history')
        } finally {
            if (origClientHeight) {
                Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
            }
            if (origScrollHeight) {
                Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
            }
        }
    })
})
