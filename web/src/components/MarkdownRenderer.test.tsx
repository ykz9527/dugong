import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { encodeBase64 } from '@/lib/utils'
import type { ApiClient } from '@/api/client'
import { MarkdownRenderer } from './MarkdownRenderer'

const navigate = vi.fn()
vi.mock('@tanstack/react-router', async () => {
    const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router')
    return {
        ...actual,
        useNavigate: () => navigate,
    }
})

function chatContext(workspacePath: string): HappyChatContextValue {
    return {
        api: {} as ApiClient,
        sessionId: 'session-1',
        metadata: { path: workspacePath, host: 'local' },
        terminalToolDisplayMode: 'compact',
        disabled: false,
        onRefresh: () => {},
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        showSessionSummaryInChat: false,
        loadOlderMessagesPreservingScroll: async () => 'loaded',
    }
}

describe('MarkdownRenderer', () => {
    beforeEach(() => {
        navigate.mockReset()
    })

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

    it('previews in-workspace file:// links (CJK, percent-encoded, .svg, #L10-L20, localhost) and renders out-of-workspace/invalid links as inert', () => {
        const workspace = '/home/fdse/ytest/pppt'
        const storyPath = `${workspace}/代码数字孪生-整体故事.md`
        const svgPath = `${workspace}/ppt-work/goal-4slide/svg_output/03_project_understanding.svg`
        const notesPath = `${workspace}/notes.md`
        const encodedStory = encodeURI(storyPath)

        const content = [
            `- [代码数字孪生-整体故事.md](file://${storyPath})`,
            `- [编码路径](file://${encodedStory}#L10-L20)`,
            `- [03_project_understanding.svg](file://${svgPath})`,
            `- [本机路径](file://localhost${notesPath}:10:2)`,
            `- [工作区外](file:///etc/passwd.sh)`,
            `- [路径穿越](file://${workspace}/../../etc/passwd.sh)`,
            `- [非法主机](file://other-host${notesPath})`,
            `- [危险脚本](javascript:alert(1))`,
        ].join('\n')

        render(
            <I18nProvider>
                <HappyChatProvider value={chatContext(workspace)}>
                    <MarkdownRenderer content={content} />
                </HappyChatProvider>
            </I18nProvider>
        )

        // Never emit native file: or javascript: in DOM anchors.
        const anchors = Array.from(document.querySelectorAll('a'))
        expect(anchors.map((a) => a.textContent)).toEqual([
            '代码数字孪生-整体故事.md',
            '编码路径',
            '03_project_understanding.svg',
            '本机路径',
        ])
        for (const a of anchors) {
            const href = a.getAttribute('href') ?? ''
            expect(href).not.toMatch(/^file:/i)
            expect(href).not.toMatch(/^javascript:/i)
            expect(href).toContain('/sessions/session-1/file?')
        }

        const expectedPaths = [storyPath, storyPath, svgPath, notesPath]
        anchors.forEach((a, idx) => {
            const parsed = new URL(a.getAttribute('href')!, 'https://dugong.example')
            expect(parsed.searchParams.get('path')).toBe(encodeBase64(expectedPaths[idx]!))
            expect(parsed.searchParams.get('origin')).toBe('chat')
        })

        // Clicking opens the in-app file preview route.
        fireEvent.click(anchors[0]!)
        expect(navigate).toHaveBeenCalledWith({
            to: '/sessions/$sessionId/file',
            params: { sessionId: 'session-1' },
            search: { path: encodeBase64(storyPath), origin: 'chat' },
            resetScroll: false,
        })

        // Out-of-workspace, traversal, remote host, and denied schemes render inert without underlines.
        const inerts = Array.from(document.querySelectorAll('.aui-md-a-inert'))
        expect(inerts.map((el) => el.textContent)).toEqual([
            '工作区外',
            '路径穿越',
            '非法主机',
            '危险脚本',
        ])
    })

    it('previews in-workspace Windows file:///C:/... links and fails closed outside workspace', () => {
        const workspace = 'C:\\Users\\dev\\project'
        const content = [
            '[handoff.md](file:///C:/Users/dev/project/handoff.md#L10-L20)',
            '[outside.ts](file:///D:/outside/secret.ts)',
        ].join(' ')

        render(
            <I18nProvider>
                <HappyChatProvider value={chatContext(workspace)}>
                    <MarkdownRenderer content={content} />
                </HappyChatProvider>
            </I18nProvider>
        )

        const anchors = Array.from(document.querySelectorAll('a'))
        expect(anchors).toHaveLength(1)
        expect(anchors[0]?.textContent).toBe('handoff.md')
        const parsed = new URL(anchors[0]!.getAttribute('href')!, 'https://dugong.example')
        expect(parsed.searchParams.get('path')).toBe(encodeBase64('C:/Users/dev/project/handoff.md'))

        const inerts = Array.from(document.querySelectorAll('.aui-md-a-inert'))
        expect(inerts.map((el) => el.textContent)).toEqual(['outside.ts'])
    })

    it('handles bare file:/// autolinks, spaces, literal %, and sibling-prefix workspace boundaries', () => {
        const workspace = '/home/fdse/My Docs'
        const spacedPath = `${workspace}/代码 数字.md`
        const percentPath = `${workspace}/report 50%.md`
        const barePath = `${workspace}/notes.md`
        const siblingPath = '/home/fdse/My Docs-other/leak.md'

        const content = [
            `[空格文档](<file://${spacedPath}>)`,
            `[百分比文档](file:///home/fdse/My%20Docs/report%2050%25.md)`,
            `[兄弟目录](file://${encodeURI(siblingPath)})`,
            `详见 file:///home/fdse/My%20Docs/notes.md#L10-L20。`,
        ].join('\n\n')

        render(
            <I18nProvider>
                <HappyChatProvider value={chatContext(workspace)}>
                    <MarkdownRenderer content={content} />
                </HappyChatProvider>
            </I18nProvider>
        )

        const anchors = Array.from(document.querySelectorAll('a'))
        expect(anchors.map((a) => a.textContent)).toEqual([
            '空格文档',
            '百分比文档',
            'file:///home/fdse/My%20Docs/notes.md#L10-L20',
        ])
        const decodedTargets = anchors.map((a) => {
            const parsed = new URL(a.getAttribute('href')!, 'https://dugong.example')
            return parsed.searchParams.get('path')
        })
        expect(decodedTargets).toEqual([
            encodeBase64(spacedPath),
            encodeBase64(percentPath),
            encodeBase64(barePath),
        ])

        const inerts = Array.from(document.querySelectorAll('.aui-md-a-inert'))
        expect(inerts.map((el) => el.textContent)).toEqual(['兄弟目录'])
    })

    it('renders file:// links as inert in standalone mode (no session context)', () => {
        render(
            <I18nProvider>
                <MarkdownRenderer
                    standalone
                    content="[代码数字孪生-整体故事.md](file:///home/fdse/ytest/pppt/代码数字孪生-整体故事.md)"
                />
            </I18nProvider>
        )

        expect(document.querySelector('a')).toBeNull()
        expect(document.querySelector('.aui-md-a-inert')?.textContent).toBe('代码数字孪生-整体故事.md')
    })
})
