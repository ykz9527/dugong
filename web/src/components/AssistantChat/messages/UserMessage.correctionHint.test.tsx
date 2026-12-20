// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { HappyUserMessage } from './UserMessage'

let mockState = {
    message: {
        id: 'm-3',
        role: 'user',
        index: 2,
        createdAt: new Date('2026-12-19T12:00:00Z'),
        content: [{ type: 'text', text: '' }],
        metadata: { custom: {} }
    },
    thread: {
        isRunning: false,
        messages: [{}, {}, {}]
    }
}

vi.mock('@assistant-ui/react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@assistant-ui/react')>()
    return {
        ...actual,
        MessagePrimitive: {
            ...actual.MessagePrimitive,
            Root: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
                <div {...rest}>{children}</div>
            )
        },
        useAuiState: (selector: (state: typeof mockState) => unknown) => selector(mockState)
    }
})

afterEach(() => {
    cleanup()
})

function renderUserMessage(options: {
    text: string
    index?: number
    threadLength?: number
    dismissed?: boolean
    onMarkCorrection?: (payload: { text: string; messageId?: string }) => void
    onDismissCorrectionHint?: (messageId: string) => void
}) {
    const length = options.threadLength ?? 3
    mockState = {
        message: {
            id: 'm-3',
            role: 'user',
            index: options.index ?? 2,
            createdAt: new Date('2026-12-19T12:00:00Z'),
            content: [{ type: 'text', text: options.text }],
            metadata: { custom: {} }
        },
        thread: {
            isRunning: false,
            messages: Array.from({ length }, () => ({}))
        }
    }

    const onMarkCorrection = options.onMarkCorrection ?? vi.fn()
    const onDismissCorrectionHint = options.onDismissCorrectionHint ?? vi.fn()

    const ctx: HappyChatContextValue = {
        api: {} as ApiClient,
        sessionId: 's-1',
        metadata: null,
        terminalToolDisplayMode: 'compact',
        showSessionSummaryInChat: false,
        disabled: false,
        onRefresh: vi.fn(),
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        loadOlderMessagesPreservingScroll: vi.fn(async () => 'loaded' as const),
        onMarkCorrection,
        isCorrectionHintDismissed: () => options.dismissed === true,
        onDismissCorrectionHint
    }

    render(
        <I18nProvider>
            <HappyChatProvider value={ctx}>
                <HappyUserMessage />
            </HappyChatProvider>
        </I18nProvider>
    )

    return { onMarkCorrection, onDismissCorrectionHint }
}

describe('HappyUserMessage proactive correction hint', () => {
    it('shows the quiet Save lesson pill on recent corrections and triggers action/dismiss', () => {
        const text = '以后实验输出都放 /mnt/yk-pro-taskflow/，不要改动原文件'
        const { onMarkCorrection, onDismissCorrectionHint } = renderUserMessage({ text })

        const hint = screen.getByTestId('correction-hint')
        expect(hint.getAttribute('data-hapi-share-action')).toBe('true')
        // Do not show a duplicate hover bookmark button beside the proactive pill.
        expect(screen.queryByTestId('mark-correction-button')).toBeNull()

        fireEvent.click(screen.getByTestId('correction-hint-action'))
        expect(onMarkCorrection).toHaveBeenCalledWith({ text, messageId: 'm-3' })

        fireEvent.click(screen.getByTestId('correction-hint-dismiss'))
        expect(onDismissCorrectionHint).toHaveBeenCalledWith('m-3')
    })

    it('shows the one-click hover bookmark on normal messages and hides it on ultra-short replies', () => {
        const normalText = 'Sounds good, go ahead and deploy.'
        const { onMarkCorrection } = renderUserMessage({ text: normalText })
        expect(screen.queryByTestId('correction-hint')).toBeNull()
        fireEvent.click(screen.getByTestId('mark-correction-button'))
        expect(onMarkCorrection).toHaveBeenCalledWith({ text: normalText, messageId: 'm-3' })
        cleanup()

        renderUserMessage({ text: 'A' })
        expect(screen.queryByTestId('correction-hint')).toBeNull()
        expect(screen.queryByTestId('mark-correction-button')).toBeNull()
        cleanup()

        renderUserMessage({
            text: '以后实验输出都放 /mnt/yk-pro-taskflow/，不要改动原文件',
            index: 0,
            threadLength: 2
        })
        expect(screen.queryByTestId('correction-hint')).toBeNull()
        expect(screen.getByTestId('mark-correction-button')).toBeTruthy()
        cleanup()

        renderUserMessage({
            text: '以后实验输出都放 /mnt/yk-pro-taskflow/，不要改动原文件',
            dismissed: true
        })
        expect(screen.queryByTestId('correction-hint')).toBeNull()
        expect(screen.getByTestId('mark-correction-button')).toBeTruthy()
    })
})
