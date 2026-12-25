import type { BugReportStatus } from '@hapi/protocol'
import { GIT_HOST_OWNER_NAMESPACE } from '../gitHost'
import type { PushPayload } from '../push/pushService'
import type { Store, StoredBugReport, StoredWorkspaceUser } from '../store'

export const TRIAGE_ACTOR = '自动分诊'
export const FIX_ACTOR = '自动修复'
export const DEPLOY_ACTOR = '自动部署'

const SYSTEM_ACTORS: ReadonlySet<string> = new Set([
    TRIAGE_ACTOR,
    FIX_ACTOR,
    DEPLOY_ACTOR
])

/** True when an event actor name belongs to the automated bug-report pipeline. */
export function isSystemBugReportActor(actorName: string | null | undefined): boolean {
    return typeof actorName === 'string' && SYSTEM_ACTORS.has(actorName)
}

/**
 * Parse `DUGONG_BUG_ADMINS` (comma-separated workspace user names or ids).
 * Returns `null` when unset or empty.
 */
export function readBugAdmins(env: NodeJS.ProcessEnv = process.env): string[] | null {
    const raw = env.DUGONG_BUG_ADMINS?.trim()
    if (!raw) return null
    const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)
    return entries.length > 0 ? entries : null
}

/** Whether a workspace user in the owner namespace matches a configured `DUGONG_BUG_ADMINS` list. */
export function matchesBugAdmin(
    user: Pick<StoredWorkspaceUser, 'id' | 'name'>,
    admins: readonly string[]
): boolean {
    return admins.includes(user.id) || admins.includes(user.name)
}

/**
 * Resolve configured `DUGONG_BUG_ADMINS` entries to workspace users in the
 * owner namespace.
 *
 * Fail-closed for notifications: when `admins` is unset (`null`) or empty,
 * returns `[]` so admin pushes never broadcast to ordinary non-admin users.
 */
export function resolveBugAdminUsers(
    workspaceUsers: Pick<Store['workspaceUsers'], 'list'>,
    admins: readonly string[] | null,
    dbAdminIds?: readonly string[] | null
): StoredWorkspaceUser[] {
    if (dbAdminIds && dbAdminIds.length > 0) {
        const idSet = new Set(dbAdminIds)
        return workspaceUsers
            .list(GIT_HOST_OWNER_NAMESPACE)
            .filter((user) => idSet.has(user.id))
    }
    if (!admins || admins.length === 0) return []
    return workspaceUsers
        .list(GIT_HOST_OWNER_NAMESPACE)
        .filter((user) => matchesBugAdmin(user, admins))
}

/**
 * Statuses that need admin judgment or action:
 * - `needs_human`: feature requests, unclear/config reports, triage errors, or
 *   auto-fix failures/takeovers
 * - `awaiting_deploy`: fix PR is ready and awaits admin review/merge/deploy
 */
export const ADMIN_NOTIFY_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'needs_human',
    'awaiting_deploy'
])

/**
 * Statuses pushed to the reporter:
 * - `needs_info` / `cannot_reproduce`: reporter reply needed
 * - `deployed`: fix is live (primary completion notification)
 * - `not_ours` / `duplicate` / `closed`: clear final outcomes
 *
 * Internal pipeline states (`received`, `triaging`, `queued`, `reproducing`,
 * `fixing`) and admin-action states (`needs_human`, `awaiting_deploy`) stay
 * silent on the reporter side unless an admin explicitly writes a note.
 */
export const REPORTER_NOTIFY_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'needs_info',
    'cannot_reproduce',
    'not_ours',
    'duplicate',
    'deployed',
    'closed'
])

/**
 * Final outcome statuses forwarded to duplicate-report followers.
 * Interactive questions (`needs_info`, `cannot_reproduce`) only go to the
 * primary report's reporter because duplicate rows remain in `duplicate`.
 */
const FOLLOWER_NOTIFY_STATUSES: ReadonlySet<BugReportStatus> = new Set([
    'not_ours',
    'deployed',
    'closed'
])

/**
 * What a reporter's phone says when their report has user-facing news
 * (design §5.1). Chinese like the people who file them; no greetings, no
 * exclamation marks.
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

export type BugReportUpdateSource = 'system' | 'admin'

export type BugReportUpdate = {
    /** Set only when the status actually changed. */
    status?: BugReportStatus
    note?: string | null
    /** Automated pipeline (`system`, default) vs an admin editing the report (`admin`). */
    source?: BugReportUpdateSource
    /** Acting admin's workspace user id, skipped so admins are not pushed for their own edit. */
    actorUserId?: string | null
    /** Optional admin-only detail (e.g. fix card evidence), never included in reporter pushes. */
    adminReason?: string | null
}

function clipText(text: string, max: number): string {
    const singleLine = text.replace(/\s+/g, ' ').trim()
    return singleLine.length > max ? `${singleLine.slice(0, max)}…` : singleLine
}

function extractPullNumber(url: string | null | undefined): string | null {
    if (!url) return null
    const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url)
    return match ? `#${match[1]}` : null
}

export function reporterReportUrl(reportId: string): string {
    return `/sessions?report=${encodeURIComponent(reportId)}`
}

export function adminReportUrl(reportId: string): string {
    return `/console/reports?report=${encodeURIComponent(reportId)}`
}

export function shouldNotifyReporter(update: BugReportUpdate): boolean {
    if (update.status && REPORTER_NOTIFY_STATUSES.has(update.status)) return true
    return update.source === 'admin' && Boolean(update.note?.trim())
}

export function shouldNotifyAdmins(update: BugReportUpdate): boolean {
    return Boolean(update.status && ADMIN_NOTIFY_STATUSES.has(update.status))
}

export function buildBugReportPush(report: StoredBugReport, update: BugReportUpdate): PushPayload | null {
    if (!shouldNotifyReporter(update)) return null
    const note = update.note?.trim() || null
    if (!update.status && !note) return null
    const excerpt = report.text.length > EXCERPT_CHARS ? `${report.text.slice(0, EXCERPT_CHARS)}…` : report.text
    const title = update.status ? STATUS_TITLES[update.status] : '报告有新说明'
    return {
        title,
        body: note ? `${note}\n「${excerpt}」` : `「${excerpt}」`,
        tag: `bug-report-${report.id}`,
        data: {
            type: 'bug-report',
            url: reporterReportUrl(report.id)
        }
    }
}

function buildAdminTitle(report: StoredBugReport, status: BugReportStatus): string {
    if (status === 'awaiting_deploy') return '修复已就绪，待合并部署'
    if (report.fix) return '自动修复需要人工接管'
    if (report.triage?.classification === 'feature_request') return '新功能建议待判断'
    if (report.triage?.error) return '自动分诊失败，待处理'
    return '问题报告待管理员处理'
}

function buildAdminReason(report: StoredBugReport, update: BugReportUpdate): string {
    if (update.status === 'awaiting_deploy') {
        const note = update.note?.trim()
        if (note) return clipText(note, 80)
        const pull = extractPullNumber(report.fix?.pullRequestUrl)
        return pull ? `PR ${pull} 待合并部署` : '已修好，等待合并部署'
    }
    const adminReason = update.adminReason?.trim()
    const note = update.note?.trim()
    if (note && adminReason) return `${clipText(note, 40)}：${clipText(adminReason, 60)}`
    if (adminReason) return clipText(adminReason, 80)
    if (note) return clipText(note, 80)
    if (report.triage?.error) return `分诊失败：${clipText(report.triage.error, 60)}`
    switch (report.triage?.classification) {
        case 'feature_request':
            return '新功能建议，待排期判断'
        case 'config_or_usage':
            return '配置或用法问题，待人工回复'
        case 'unclear':
            return '信息仍不明确，待人工判断'
        default:
            return report.fix ? '自动修复已停止，待人工接管' : '等待管理员判断处理'
    }
}

export function buildAdminBugReportPush(report: StoredBugReport, update: BugReportUpdate): PushPayload | null {
    if (!shouldNotifyAdmins(update) || !update.status) return null
    const reporterName = report.reporterName?.trim() || '匿名用户'
    const reporter = report.originId !== null ? `${reporterName}（${report.sourceHub}）` : reporterName
    const reason = buildAdminReason(report, update)
    const summary = clipText(report.triage?.summary?.trim() || report.text, EXCERPT_CHARS)
    return {
        title: buildAdminTitle(report, update.status),
        body: `提交人：${reporter} · ${reason}\n「${summary}」`,
        tag: `bug-report-admin-${report.id}`,
        data: {
            type: 'bug-report-admin',
            url: adminReportUrl(report.id)
        }
    }
}

export type BugReportPushSender = {
    sendToWorkspaceUser: (namespace: string, workspaceUserId: string, payload: PushPayload) => Promise<number>
}

export type AdminNotifyOptions = {
    workspaceUsers: Pick<Store['workspaceUsers'], 'list'>
    admins: readonly string[] | null
    /** Active DB admin user ids (when Better Auth user roles are active). */
    dbAdminIds?: readonly string[] | null
    /** Owner-namespace workspace user ids to skip (e.g. acting admin). */
    excludeUserIds?: ReadonlySet<string>
}

export type ReporterNotifyOptions = {
    /** `${namespace}:${workspaceUserId}` keys to skip (dedup against admin push or self-action). */
    excludeKeys?: ReadonlySet<string>
}

function recipientKey(namespace: string, workspaceUserId: string): string {
    return `${namespace}:${workspaceUserId}`
}

/**
 * Send a push payload to every resolved admin in the owner namespace.
 * Returns the workspace user ids that were targeted (for deduplication).
 */
export async function sendPushToBugAdmins(
    sender: BugReportPushSender | null,
    options: AdminNotifyOptions,
    payload: PushPayload
): Promise<string[]> {
    if (!sender) return []
    const hasDbAdmins = Boolean(options.dbAdminIds && options.dbAdminIds.length > 0)
    if (!hasDbAdmins && (!options.admins || options.admins.length === 0)) {
        console.warn('[bugReports] No admin accounts or DUGONG_BUG_ADMINS configured; skipping admin push')
        return []
    }
    const users = resolveBugAdminUsers(options.workspaceUsers, options.admins, options.dbAdminIds)
    if (users.length === 0) {
        console.warn(`[bugReports] Configured admins matched no workspace users in ${GIT_HOST_OWNER_NAMESPACE}; skipping admin push`)
        return []
    }
    const targets = options.excludeUserIds
        ? users.filter((user) => !options.excludeUserIds?.has(user.id))
        : users
    if (targets.length === 0) return []
    await Promise.all(targets.map(async (user) => {
        try {
            await sender.sendToWorkspaceUser(GIT_HOST_OWNER_NAMESPACE, user.id, payload)
        } catch (error) {
            console.error(`[bugReports] Push to admin ${user.name} (${user.id}) failed:`, error)
        }
    }))
    return targets.map((user) => user.id)
}

/**
 * Tell configured admins when a report needs judgment or action
 * (`needs_human`, `awaiting_deploy`, fix card failures).
 * Returns the targeted admin workspace user ids so callers can deduplicate.
 */
export async function notifyAdmins(
    sender: BugReportPushSender | null,
    report: StoredBugReport,
    update: BugReportUpdate,
    options: AdminNotifyOptions
): Promise<string[]> {
    // Edge forwarding hubs mirror status from the center; admin alerts belong on the center only.
    if (report.forwarding !== null) return []
    const payload = buildAdminBugReportPush(report, update)
    if (!payload) return []
    const exclude = new Set(options.excludeUserIds)
    if (update.actorUserId) exclude.add(update.actorUserId)
    return await sendPushToBugAdmins(sender, { ...options, excludeUserIds: exclude }, payload)
}

/** Tell the reporter, on the devices that chose them, when their report has user-facing news. */
export async function notifyReporter(
    sender: BugReportPushSender | null,
    report: StoredBugReport,
    update: BugReportUpdate,
    options?: ReporterNotifyOptions
): Promise<boolean> {
    if (!sender || !report.reporterId) return false
    const key = recipientKey(report.namespace, report.reporterId)
    if (options?.excludeKeys?.has(key)) return false
    const payload = buildBugReportPush(report, update)
    if (!payload) return false
    try {
        await sender.sendToWorkspaceUser(report.namespace, report.reporterId, payload)
        return true
    } catch (error) {
        console.error('[bugReports] Push to reporter failed:', error)
        return false
    }
}

/**
 * The reporter, and everyone whose report was folded into this one as a
 * duplicate (design §2.1: they follow the original's resolution). Each push
 * links to the person's own report, deduplicated per workspace user.
 */
export async function notifyFollowers(
    sender: BugReportPushSender | null,
    duplicates: StoredBugReport[],
    report: StoredBugReport,
    update: BugReportUpdate,
    options?: ReporterNotifyOptions
): Promise<void> {
    const seen = new Set(options?.excludeKeys)
    if (update.source === 'admin' && update.actorUserId) {
        seen.add(recipientKey(GIT_HOST_OWNER_NAMESPACE, update.actorUserId))
    }
    if (report.reporterId) {
        const sent = await notifyReporter(sender, report, update, { excludeKeys: seen })
        if (sent) seen.add(recipientKey(report.namespace, report.reporterId))
    }
    if (!update.status || !FOLLOWER_NOTIFY_STATUSES.has(update.status)) return
    const followerTargets: StoredBugReport[] = []
    for (const duplicate of duplicates) {
        if (!duplicate.reporterId) continue
        const key = recipientKey(duplicate.namespace, duplicate.reporterId)
        if (seen.has(key)) continue
        seen.add(key)
        followerTargets.push(duplicate)
    }
    await Promise.all(followerTargets.map((duplicate) =>
        notifyReporter(sender, duplicate, { status: update.status, note: update.note, source: update.source })
    ))
}

/**
 * Route a report update to admins and/or reporter+followers according to
 * status and source, deduplicating when a reporter is also an admin.
 */
export async function notifyBugReportUpdate(
    sender: BugReportPushSender | null,
    store: Pick<Store, 'bugReports' | 'workspaceUsers'>,
    admins: readonly string[] | null,
    report: StoredBugReport,
    update: BugReportUpdate,
    dbAdminIds?: readonly string[] | null
): Promise<void> {
    const adminIds = await notifyAdmins(sender, report, update, {
        workspaceUsers: store.workspaceUsers,
        admins,
        dbAdminIds
    })
    const excludeKeys = new Set(adminIds.map((id) => recipientKey(GIT_HOST_OWNER_NAMESPACE, id)))
    const duplicates = store.bugReports.listDuplicatesOf(report.id)
    await notifyFollowers(sender, duplicates, report, update, { excludeKeys })
}
