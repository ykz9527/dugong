import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { MarkdownRenderer } from './MarkdownRenderer'

describe('MarkdownRenderer', () => {
    afterEach(() => {
        cleanup()
    })

    it('renders fenced code blocks with the shared syntax highlighter shell in standalone mode', () => {
        render(
            <I18nProvider>
                <MarkdownRenderer standalone content={'```ts\nexport const ok = true\n```'} />
            </I18nProvider>
        )

        expect(document.querySelector('.aui-md-codeblock')).toBeTruthy()
    })

    it('renders inline code without the fenced-code shell in standalone mode', () => {
        render(
            <I18nProvider>
                <MarkdownRenderer standalone content={'Use `npm test` here.'} />
            </I18nProvider>
        )

        expect(document.querySelector('.aui-md-codeblock')).toBeFalsy()
        expect(document.querySelector('.aui-md-code')).toBeTruthy()
    })

    it('lazily loads KaTeX and renders inline and block TeX math in standalone mode', async () => {
        render(
            <I18nProvider>
                <MarkdownRenderer
                    standalone
                    content={'Inline $E = mc^2$ and \\(a + b\\).\n\n\\[\n\\frac{1}{2}\n\\]'}
                />
            </I18nProvider>
        )

        await waitFor(() => {
            expect(document.querySelectorAll('.katex').length).toBe(3)
            expect(document.querySelector('.katex-display')).toBeTruthy()
        })
    })

    it('lazily loads KaTeX and renders TeX math in assistant-ui thread mode', async () => {
        render(
            <I18nProvider>
                <MarkdownRenderer
                    content={'Inline $x_1 + x_2$ and block:\n$$\\sum_{i=1}^n i$$'}
                />
            </I18nProvider>
        )

        await waitFor(() => {
            expect(document.querySelectorAll('.katex').length).toBe(2)
            expect(document.querySelector('.katex-display')).toBeTruthy()
        })
    })
})
