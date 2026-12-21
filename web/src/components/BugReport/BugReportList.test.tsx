import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BugReport, BugReportSummary } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { BugReportList } from './BugReportList'

vi.mock('@tanstack/react-router', () => ({
    Link: ({ children, className }: { children: React.ReactNode; className?: string }) => (
        <a className={className}>{children}</a>
    )
}))

afterEach(() => {
    cleanup()
})

function makeSummary(overrides: Partial<BugReportSummary>): BugReportSummary {
    return {
        id: 'rep-1',
        namespace: 'default',
        sourceHub: 'hub-a',
        forwarding: null,
        reporterId: 'u-1',
        reporterName: 'alice',
        text: '支持跨 agent 复制会话',
        status: 'needs_human',
        sessionId: null,
        taskId: null,
        screenshotCount: 0,
        createdAt: 1000,
        updatedAt: 1000,
        ...overrides
    }
}

describe('BugReportList admin one-click start task', () => {
    it('lets an admin start a task directly from a needs_human feature request', async () => {
        HTMLElement.prototype.scrollIntoView = vi.fn()
        localStorage.setItem('hapi-lang', 'zh-CN')
        const summary = makeSummary({ id: 'rep-feat-1', status: 'needs_human' })
        const detail: BugReport = {
            ...summary,
            events: [{ id: 'ev-1', at: 1000, kind: 'status', status: 'needs_human', note: null, actorName: '自动分诊' }],
            context: {},
            triage: {
                classification: 'feature_request',
                severity: null,
                summary: '支持对话切换或复制给新 agent',
                knownIssue: null,
                duplicateOf: null,
                by: 'model',
                at: 1000,
                error: null
            },
            fix: null
        }
        const startedReport: BugReport = {
            ...detail,
            status: 'fixing',
            fix: { taskId: 'task-1', sessionId: 'sess-1', pullRequestUrl: null }
        }
        const startBugReportTask = vi.fn(async () => ({ report: startedReport }))
        const getBugReport = vi.fn(async () => ({ report: detail }))
        const api = {
            getBugReport,
            startBugReportTask
        } as unknown as ApiClient

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <BugReportList
                        api={api}
                        reports={[summary]}
                        workspaceUserId="u-admin"
                        isAdmin
                        showReporter
                        openId={summary.id}
                        emptyText="empty"
                    />
                </I18nProvider>
            </QueryClientProvider>
        )

        const startBtn = await screen.findByRole('button', { name: '转为任务并开工' })
        fireEvent.click(startBtn)
        await waitFor(() => {
            expect(startBugReportTask).toHaveBeenCalledWith('rep-feat-1', { workspaceUserId: 'u-admin' })
        })
    })
})
