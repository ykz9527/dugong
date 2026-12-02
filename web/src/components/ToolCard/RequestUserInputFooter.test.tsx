import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { ChatToolCall } from '@/chat/types'

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: {
            notification: vi.fn(),
            selection: vi.fn()
        }
    })
}))

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key })
}))

import { RequestUserInputFooter } from './RequestUserInputFooter'
import { AskUserQuestionFooter } from './AskUserQuestionFooter'

const choice = { id: 'choice', question: 'Choose', isOther: true, options: [{ label: 'Alpha' }, { label: 'Beta' }] }

function makeTool(input: unknown): ChatToolCall {
    return {
        id: 'request-1',
        name: 'request_user_input',
        state: 'pending',
        input,
        createdAt: 1,
        startedAt: null,
        completedAt: null,
        execStartedAt: null,
        execCompletedAt: null,
        description: null,
        permission: {
            id: 'permission-1',
            status: 'pending'
        }
    }
}

describe('RequestUserInputFooter', () => {
    it('uses a Pi extension pure-text placeholder and prefill when initializing the request', () => {
        render(
            <RequestUserInputFooter
                api={{} as ApiClient}
                sessionId="session-1"
                tool={makeTool({
                    questions: [{
                        id: 'comment',
                        question: 'Comment',
                        options: [],
                        placeholder: 'Describe the change',
                        prefill: 'Initial draft'
                    }]
                })}
                disabled={false}
                onDone={vi.fn()}
            />
        )

        const textarea = screen.getByRole('textbox')
        expect(textarea).toHaveAttribute('placeholder', 'Describe the change')
        expect(textarea).toHaveValue('Initial draft')
    })
})

// Browser translation can replace React's text node with <font> elements.
// Exercise both the start and finish of submission with those nodes displaced.
it.each([RequestUserInputFooter, AskUserQuestionFooter])('submits and recovers from failure after browser translation replaces button text (%#)', async (Footer) => {
    const approvePermission = vi.fn().mockResolvedValue(undefined)
    render(<Footer
        api={{ approvePermission } as unknown as ApiClient}
        sessionId="session-1"
        tool={{ ...makeTool({ questions: [choice] }), name: Footer === AskUserQuestionFooter ? 'AskUserQuestion' : 'request_user_input' }}
        disabled={false}
        onDone={vi.fn()}
    />)
    let rejectSubmission!: (reason: Error) => void
    approvePermission.mockImplementationOnce(() => new Promise((_, reject) => { rejectSubmission = reject }))
    // RequestUserInputFooter renders options as buttons, AskUserQuestionFooter as radios.
    fireEvent.click(screen.queryByRole('radio', { name: /Alpha/ }) ?? screen.getByRole('button', { name: /Alpha/ }))
    const button = screen.getByRole('button', { name: 'tool.submit' })
    const translateLabel = () => {
        const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT)
        let text = walker.nextNode()
        while (text && !text.textContent?.startsWith('tool.')) text = walker.nextNode()
        expect(text).not.toBeNull()
        const font = document.createElement('font')
        font.textContent = '确认'
        text!.parentNode!.replaceChild(font, text!)
    }
    translateLabel()
    fireEvent.click(button)
    expect(approvePermission).toHaveBeenCalledOnce()
    expect(button).toHaveAttribute('aria-busy', 'true')
    translateLabel()
    rejectSubmission(new Error('Try again'))
    await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'false'))
    expect(screen.getByText('Try again')).toBeInTheDocument()
    fireEvent.click(button)
    await waitFor(() => expect(approvePermission).toHaveBeenCalledTimes(2))
})
