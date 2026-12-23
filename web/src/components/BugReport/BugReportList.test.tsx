import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BugReport, BugReportSummary, DeployRun } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { BugReportDetailPanel } from './BugReportDetailPanel'
import { BugReportList } from './BugReportList'
import { DeployRunList } from './DeployRunList'
import { countAttentionDeployRuns } from './bugReportStatus'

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

function makeDeployRun(overrides: Partial<DeployRun>): DeployRun {
    return {
        id: 'run-1',
        status: 'failed',
        reportIds: [],
        pulls: [],
        commit: null,
        baseCommit: null,
        scope: 'web',
        steps: [],
        error: 'policy gate',
        createdAt: 1000,
        updatedAt: 1000,
        ...overrides
    }
}

describe('BugReportList simplified admin workflow', () => {
    it('shows concise primary actions by default, hides advanced forms behind Details, and starts a task in one click', async () => {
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

        const startBtn = await screen.findByRole('button', { name: '开工' })
        expect(screen.getByRole('button', { name: '不做' })).toBeInTheDocument()
        // Triage & status dropdowns stay collapsed behind Details.
        expect(screen.queryByLabelText('分类')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: '详情' }))
        expect(screen.getByLabelText('分类')).toBeInTheDocument()

        fireEvent.click(startBtn)
        await waitFor(() => {
            expect(startBugReportTask).toHaveBeenCalledWith('rep-feat-1', { workspaceUserId: 'u-admin' })
        })
    })

    it('lets an admin trigger Merge & deploy directly inside the sidebar drawer without leaving to Console', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const detail: BugReport = {
            ...makeSummary({
                id: 'rep-math-1',
                status: 'awaiting_deploy',
                text: '支持渲染 TeX 数学公式',
                fixPullRequestUrl: 'https://github.com/ykz9527/dugong/pull/87',
                fixPullRequestState: 'open'
            }),
            events: [{ id: 'ev-1', at: 1000, kind: 'status', status: 'awaiting_deploy', note: null, actorName: '自动修复' }],
            context: {},
            triage: null,
            fix: {
                taskId: 'task-87',
                sessionId: 'sess-87',
                pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/87',
                pullRequestState: 'open'
            }
        }
        const deployBugReport = vi.fn(async () => ({ report: detail, run: null }))
        const api = {
            getBugReport: vi.fn(async () => ({ report: detail })),
            getDeployRuns: vi.fn(async () => ({ configured: true, paused: false, runs: [] })),
            deployBugReport
        } as unknown as ApiClient

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <BugReportDetailPanel
                        api={api}
                        reportId="rep-math-1"
                        workspaceUserId="u-admin"
                        isAdmin
                        onClose={vi.fn()}
                    />
                </I18nProvider>
            </QueryClientProvider>
        )

        const deployBtn = await screen.findByRole('button', { name: '合并并部署' })
        expect(screen.getByRole('link', { name: '查看改动 #87' })).toBeInTheDocument()
        fireEvent.click(deployBtn)
        await waitFor(() => {
            expect(deployBugReport).toHaveBeenCalledWith('rep-math-1', { workspaceUserId: 'u-admin' })
        })
    })

    it('ignores historical failed runs and avoids double-counting covered ready runs in alert counts', () => {
        const runs = [
            makeDeployRun({ id: 'r-fail-1', status: 'failed' }),
            makeDeployRun({ id: 'r-ready-covered', status: 'ready', reportIds: ['rep-1'] }),
            makeDeployRun({ id: 'r-ready-standalone', status: 'ready', reportIds: [] })
        ]
        expect(countAttentionDeployRuns(runs)).toBe(2)
        expect(countAttentionDeployRuns(runs, new Set(['rep-1']))).toBe(1)
        expect(countAttentionDeployRuns([makeDeployRun({ id: 'r-rb', status: 'rolled_back' })])).toBe(1)
    })

    it('renders human-readable PR titles, source session link, and Details toggle in DeployRunList', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const run = makeDeployRun({
            id: 'run-88',
            status: 'done',
            error: null,
            commit: '58ce778600000000000000000000000000000000',
            pulls: [{
                url: 'https://github.com/ykz9527/dugong/pull/88',
                number: 88,
                mergeCommit: '16c8063c00000000000000000000000000000000',
                title: 'feat(web,hub): surface bug reports',
                taskTitle: '问题报告入口改造',
                sessionId: 'sess-88'
            }],
            steps: [{ key: 'build', label: '构建程序', status: 'ok', startedAt: 1000, endedAt: 2000, detail: 'ok' }]
        })
        const api = {
            getDeployRuns: vi.fn(async () => ({ configured: true, paused: false, runs: [run] }))
        } as unknown as ApiClient

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <DeployRunList api={api} workspaceUserId="u-admin" />
                </I18nProvider>
            </QueryClientProvider>
        )

        // Settled runs sit under collapsible deploy history while the top bar shows the up-to-date summary.
        expect(await screen.findByText(/当前已上线：#88 · 问题报告入口改造/)).toBeInTheDocument()
        fireEvent.click(screen.getByTestId('deploy-history-toggle'))

        const rowBtn = await screen.findByRole('button', { name: /#88 · 问题报告入口改造/ })
        fireEvent.click(rowBtn)
        expect(screen.getByText('原会话')).toBeInTheDocument()
        expect(screen.getByRole('link', { name: '查看改动 #88' })).toBeInTheDocument()
        // Step details stay collapsed behind Details toggle.
        expect(screen.queryByText('构建程序')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: '详情' }))
        expect(screen.getByText('构建程序')).toBeInTheDocument()
    })

    it('renders actionable retry, investigate, and dismiss buttons on a failed focus run and unifies ready deploy button', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const failedRun = makeDeployRun({
            id: 'run-fail-100',
            status: 'failed',
            error: 'bun run test 失败（退出码 1）\nFAIL cli/src/kimi/utils/kimiWireScanner.test.ts\nExpected: 1\nReceived: 0',
            pulls: [{
                url: 'https://github.com/ykz9527/dugong/pull/100',
                number: 100,
                mergeCommit: 'a'.repeat(40),
                taskTitle: '品牌清理'
            }]
        })
        const deployAction = vi.fn(async () => ({ run: { ...failedRun, status: 'checking' as const } }))
        const investigateDeployFailure = vi.fn(async () => ({
            run: failedRun,
            taskId: 'task-inv-100',
            sessionId: 'sess-inv-100'
        }))
        const api = {
            getDeployRuns: vi.fn(async () => ({ configured: true, paused: false, runs: [failedRun] })),
            deployAction,
            investigateDeployFailure
        } as unknown as ApiClient

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <DeployRunList api={api} workspaceUserId="u-admin" />
                </I18nProvider>
            </QueryClientProvider>
        )

        const focusCard = await screen.findByTestId('deploy-focus-run')
        expect(focusCard).toHaveTextContent('#100 · 品牌清理')
        expect(focusCard).toHaveTextContent('FAIL cli/src/kimi/utils/kimiWireScanner.test.ts')

        fireEvent.click(screen.getByRole('button', { name: '重新检查' }))
        await waitFor(() => {
            expect(deployAction).toHaveBeenCalledWith({ kind: 'retry', runId: 'run-fail-100' }, 'u-admin')
        })

        fireEvent.click(screen.getByRole('button', { name: '派智能体排查' }))
        await waitFor(() => {
            expect(investigateDeployFailure).toHaveBeenCalledWith('run-fail-100', 'u-admin')
        })
        expect(await screen.findByTestId('deploy-investigate-notice')).toHaveTextContent('打开排查会话 →')

        fireEvent.click(screen.getByRole('button', { name: '忽略' }))
        await waitFor(() => {
            expect(deployAction).toHaveBeenCalledWith({ kind: 'dismiss', runId: 'run-fail-100' }, 'u-admin')
        })

        // Ready run with warning uses the unified "上线" button while still forwarding force: true.
        cleanup()
        const readyWarn = makeDeployRun({
            id: 'run-ready-102',
            status: 'ready',
            error: '等了 30 分钟，还有 2 个会话在跑',
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/102', number: 102, mergeCommit: 'b'.repeat(40), taskTitle: '清理优化' }]
        })
        const readyApi = {
            getDeployRuns: vi.fn(async () => ({ configured: true, paused: false, runs: [readyWarn] })),
            deployAction
        } as unknown as ApiClient
        render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <I18nProvider>
                    <DeployRunList api={readyApi} workspaceUserId="u-admin" />
                </I18nProvider>
            </QueryClientProvider>
        )

        fireEvent.click(await screen.findByRole('button', { name: '上线' }))
        await waitFor(() => {
            expect(deployAction).toHaveBeenCalledWith({ kind: 'confirm', runId: 'run-ready-102', force: true }, 'u-admin')
        })
    })

    it('shows warning and one-click Force deploy button when a ready deploy run has warnings', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const detail: BugReport = {
            ...makeSummary({
                id: 'rep-warn-90',
                status: 'awaiting_deploy',
                text: '支持跨 agent 复制会话',
                fixPullRequestUrl: 'https://github.com/ykz9527/dugong/pull/90',
                fixPullRequestState: 'merged'
            }),
            events: [{ id: 'ev-1', at: 1000, kind: 'status', status: 'awaiting_deploy', note: null, actorName: '自动修复' }],
            context: {},
            triage: null,
            fix: {
                taskId: 'task-90',
                sessionId: 'sess-90',
                pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/90',
                pullRequestState: 'merged'
            }
        }
        const warnRun = makeDeployRun({
            id: 'run-warn-90',
            status: 'ready',
            reportIds: ['rep-warn-90'],
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/90', number: 90, mergeCommit: 'd'.repeat(40) }],
            error: '告警：改到敏感路径：hub/src/web/routes/bugReports.ts（bug 流水线）'
        })
        const deployAction = vi.fn(async () => ({ run: { ...warnRun, status: 'deploying' as const } }))
        const api = {
            getBugReport: vi.fn(async () => ({ report: detail })),
            getDeployRuns: vi.fn(async () => ({ configured: true, paused: false, runs: [warnRun] })),
            deployAction
        } as unknown as ApiClient

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <BugReportDetailPanel
                        api={api}
                        reportId="rep-warn-90"
                        workspaceUserId="u-admin"
                        isAdmin
                        onClose={vi.fn()}
                    />
                </I18nProvider>
            </QueryClientProvider>
        )

        expect(await screen.findByText(/告警：改到敏感路径/)).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '强制上线' }))
        await waitFor(() => {
            expect(deployAction).toHaveBeenCalledWith({ kind: 'confirm', runId: 'run-warn-90', force: true }, 'u-admin')
        })
    })

    it('surfaces the active deploy step and live wait detail without expanding Details', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const deployingRun = makeDeployRun({
            id: 'run-wait-98',
            status: 'deploying',
            error: null,
            pulls: [{ url: 'https://github.com/ykz9527/dugong/pull/98', number: 98, mergeCommit: 'e'.repeat(40), taskTitle: '加固部署流水线' }],
            steps: [
                { key: 'live-check', label: '核对线上版本', status: 'ok', startedAt: 1000, endedAt: 1500, detail: '线上 6907f7c5 → c971ac61' },
                { key: 'quiet', label: '等没有会话在跑', status: 'running', startedAt: 2000, endedAt: null, detail: '还有 2 个会话在跑（已等 1 分钟 / 上限 30 分钟）' }
            ]
        })
        const api = {
            getDeployRuns: vi.fn(async () => ({ configured: true, paused: false, runs: [deployingRun] }))
        } as unknown as ApiClient

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <DeployRunList api={api} workspaceUserId="u-admin" />
                </I18nProvider>
            </QueryClientProvider>
        )

        const activeStep = await screen.findByTestId('deploy-active-step')
        expect(activeStep).toHaveTextContent('等没有会话在跑')
        expect(activeStep).toHaveTextContent('还有 2 个会话在跑（已等 1 分钟 / 上限 30 分钟）')
        // Earlier finished steps remain folded behind Details.
        expect(screen.queryByText('核对线上版本')).toBeNull()
    })
})
