import type { BugReportStatus } from '@hapi/protocol'
import type { PushPayload } from '../push/pushService'
import type { StoredBugReport } from '../store'

/**
 * What a reporter's phone says when their report moves (design §5.1). Chinese
 * like the people who file them; no greetings, no exclamation marks.
 */
const STATUS_TITLES: Record<BugReportStatus, string> = {
    received: '已收到',
    triaging: '正在看',
    needs_info: '需要补充一句',
    needs_human: '等管理员处理',
    not_ours: '不需要修',
    duplicate: '已有人报过',
    queued: '排队中',
    reproducing: '正在复现',
    cannot_reproduce: '没能复现',
    fixing: '正在修',
    awaiting_deploy: '已修好，等待部署',
    deployed: '已部署，刷新页面',
    closed: '已关闭'
}

const EXCERPT_CHARS = 60

export type BugReportUpdate = {
    /** Set only when the status actually changed. */
    status?: BugReportStatus
    note?: string | null
}

export function buildBugReportPush(report: StoredBugReport, update: BugReportUpdate): PushPayload | null {
    if (!update.status && !update.note) return null
    const excerpt = report.text.length > EXCERPT_CHARS ? `${report.text.slice(0, EXCERPT_CHARS)}…` : report.text
    const title = update.status ? STATUS_TITLES[update.status] : '报告有新说明'
    return {
        title,
        body: update.note ? `${update.note}\n「${excerpt}」` : `「${excerpt}」`,
        tag: `bug-report-${report.id}`,
        data: {
            type: 'bug-report',
            url: `/settings/bug-reports?report=${encodeURIComponent(report.id)}`
        }
    }
}

export type BugReportPushSender = {
    sendToWorkspaceUser: (namespace: string, workspaceUserId: string, payload: PushPayload) => Promise<number>
}

/** Tell the reporter, on the devices that chose them, that their report moved. */
export async function notifyReporter(
    sender: BugReportPushSender | null,
    report: StoredBugReport,
    update: BugReportUpdate
): Promise<void> {
    if (!sender || !report.reporterId) return
    const payload = buildBugReportPush(report, update)
    if (!payload) return
    try {
        await sender.sendToWorkspaceUser(report.namespace, report.reporterId, payload)
    } catch (error) {
        console.error('[bugReports] Push to reporter failed:', error)
    }
}

/**
 * The reporter, and everyone whose report was folded into this one as a
 * duplicate (design §2.1: they follow the original's progress). Each push
 * links to the person's own report.
 */
export async function notifyFollowers(
    sender: BugReportPushSender | null,
    duplicates: StoredBugReport[],
    report: StoredBugReport,
    update: BugReportUpdate
): Promise<void> {
    await notifyReporter(sender, report, update)
    // A duplicate's own "duplicate" status was already pushed; what follows is the original's.
    if (!update.status || update.status === 'duplicate') return
    await Promise.all(duplicates.map((duplicate) => notifyReporter(sender, duplicate, { status: update.status, note: update.note })))
}
