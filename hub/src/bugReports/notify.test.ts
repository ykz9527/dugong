import { describe, expect, it } from 'bun:test'
import type { BugReportStatus } from '@hapi/protocol'
import { notifyBugAdmins } from '../deploy/launch'
import type { PushPayload } from '../push/pushService'
import { Store, type StoredBugReport } from '../store'
import {
    buildAdminBugReportPush,
    buildBugReportPush,
    notifyAdmins,
    notifyBugReportUpdate,
    notifyFollowers,
    readBugAdmins,
    resolveBugAdminUsers,
    type BugReportPushSender,
    type BugReportUpdate
} from './notify'

type RecordedPush = {
    namespace: string
    userId: string
    payload: PushPayload
}

function createPushRecorder() {
    const pushes: RecordedPush[] = []
    const sender: BugReportPushSender = {
        sendToWorkspaceUser: async (namespace, userId, payload) => {
            pushes.push({ namespace, userId, payload })
            return 1
        }
    }
    return { pushes, sender }
}

function createReport(
    store: Store,
    overrides: Partial<{
        namespace: string
        sourceHub: string
        reporterId: string | null
        reporterName: string | null
        text: string
        originId: string | null
        forwarding: 'pending' | 'sent' | null
    }> = {}
): StoredBugReport {
    return store.bugReports.create({
        namespace: overrides.namespace ?? 'default',
        sourceHub: overrides.sourceHub ?? '37.1',
        reporterId: overrides.reporterId === undefined ? null : overrides.reporterId,
        reporterName: overrides.reporterName === undefined ? 'lee' : overrides.reporterName,
        text: overrides.text ?? '希望支持 LaTeX 公式可视化展示',
        sessionId: null,
        taskId: null,
        screenshots: [],
        context: null,
        originId: overrides.originId ?? null,
        forwarding: overrides.forwarding ?? null
    })
}

describe('bug report admin parsing and resolution', () => {
    it('parses DUGONG_BUG_ADMINS safely and returns null when unset or blank', () => {
        expect(readBugAdmins({})).toBeNull()
        expect(readBugAdmins({ DUGONG_BUG_ADMINS: '' })).toBeNull()
        expect(readBugAdmins({ DUGONG_BUG_ADMINS: ' ,  , ' })).toBeNull()
        expect(readBugAdmins({ DUGONG_BUG_ADMINS: 'kzz' })).toEqual(['kzz'])
        expect(readBugAdmins({ DUGONG_BUG_ADMINS: ' kzz , user-uuid-1 , ' })).toEqual(['kzz', 'user-uuid-1'])
    })

    it('resolves admins by name or workspaceUserId only in owner namespace and fails closed when unset', () => {
        const store = new Store(':memory:')
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/home/alice'] })
        store.workspaceUsers.create({ namespace: 'team', name: 'kzz', paths: ['/home/team-kzz'] })

        // Unset / empty: never return ordinary users.
        expect(resolveBugAdminUsers(store.workspaceUsers, null)).toEqual([])
        expect(resolveBugAdminUsers(store.workspaceUsers, [])).toEqual([])

        // Match by name, by workspaceUserId, deduplicated when both match the same user.
        expect(resolveBugAdminUsers(store.workspaceUsers, ['kzz']).map((u) => u.id)).toEqual([kzz.id])
        expect(resolveBugAdminUsers(store.workspaceUsers, [alice.id]).map((u) => u.id)).toEqual([alice.id])
        expect(resolveBugAdminUsers(store.workspaceUsers, ['kzz', kzz.id, alice.id]).map((u) => u.id).sort())
            .toEqual([kzz.id, alice.id].sort())
        expect(resolveBugAdminUsers(store.workspaceUsers, ['kzz']).map((u) => u.id)).not.toContain(lee.id)
    })

    it('never broadcasts deploy admin pushes to ordinary users when DUGONG_BUG_ADMINS is unset', async () => {
        const store = new Store(':memory:')
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const { pushes, sender } = createPushRecorder()
        const payload: PushPayload = { title: '部署 #11？', body: '检查通过', data: { type: 'deploy', url: '/settings/bug-reports' } }

        await notifyBugAdmins(store, sender, null, payload)
        expect(pushes).toEqual([])

        await notifyBugAdmins(store, sender, ['ghost'], payload)
        expect(pushes).toEqual([])

        await notifyBugAdmins(store, sender, ['kzz'], payload)
        expect(pushes).toEqual([{ namespace: 'default', userId: kzz.id, payload }])
    })
})

describe('bug report notification routing', () => {
    it('routes feature_request -> needs_human to configured admins only, not the reporter', async () => {
        const store = new Store(':memory:')
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const report = createReport(store, { reporterId: lee.id, reporterName: 'lee' })
        store.bugReports.setTriage(report.id, {
            classification: 'feature_request',
            severity: null,
            summary: 'LaTeX 公式可视化展示',
            knownIssue: null,
            duplicateOf: null,
            by: 'model',
            at: 1,
            error: null
        })
        const updated = store.bugReports.addEvent(report.id, {
            status: 'needs_human',
            note: '这是新功能建议，转给负责人排期。',
            actorName: '自动分诊'
        }) as StoredBugReport

        const { pushes, sender } = createPushRecorder()
        await notifyBugReportUpdate(sender, store, ['kzz'], updated, {
            status: 'needs_human',
            note: '这是新功能建议，转给负责人排期。',
            source: 'system'
        })

        expect(pushes).toHaveLength(1)
        expect(pushes[0]).toMatchObject({
            namespace: 'default',
            userId: kzz.id,
            payload: {
                title: '新功能建议待判断',
                tag: `bug-report-admin-${report.id}`,
                data: {
                    type: 'bug-report-admin',
                    url: `/settings/bug-reports?report=${encodeURIComponent(report.id)}`
                }
            }
        })
        expect(pushes[0]?.payload.body).toContain('提交人：lee')
        expect(pushes[0]?.payload.body).toContain('这是新功能建议，转给负责人排期。')
        expect(pushes[0]?.payload.body).toContain('LaTeX 公式可视化展示')
    })

    it('routes awaiting_deploy and auto-fix failures to admins only, then deployed to reporter and duplicate followers', async () => {
        const store = new Store(':memory:')
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const lr = store.workspaceUsers.create({ namespace: 'default', name: 'lr', paths: ['/home/lr'] })
        const orig = createReport(store, { reporterId: lee.id, reporterName: 'lee', text: '发消息一直显示发送中' })
        const dup = createReport(store, { reporterId: lr.id, reporterName: 'lr', text: '我也发不出消息' })
        store.bugReports.setTriage(orig.id, {
            classification: 'dugong_bug', severity: 'S1', summary: '消息发送卡住',
            knownIssue: null, duplicateOf: null, by: 'model', at: 1, error: null
        })
        store.bugReports.setTriage(dup.id, {
            classification: 'dugong_bug', severity: 'S1', summary: '消息发送卡住',
            knownIssue: null, duplicateOf: orig.id, by: 'signature', at: 2, error: null
        })
        store.bugReports.setFix(orig.id, {
            taskId: 'task-1', startedAt: 10, cannotReproduce: 0,
            pullRequestUrl: 'https://github.com/ykz9527/dugong/pull/99'
        })

        const { pushes, sender } = createPushRecorder()
        const withFix = store.bugReports.get(orig.id) as StoredBugReport

        // Internal pipeline states stay completely silent.
        const silentUpdates: BugReportUpdate[] = [
            { status: 'received', note: null, source: 'system' },
            { status: 'triaging', note: null, source: 'system' },
            { status: 'queued', note: null, source: 'system' },
            { status: 'reproducing', note: null, source: 'system' },
            { status: 'fixing', note: null, source: 'system' },
            { status: 'fixing', note: '上线后发现新问题，已经撤回，继续修', source: 'system' }
        ]
        for (const update of silentUpdates) {
            await notifyBugReportUpdate(sender, store, ['kzz'], withFix, update)
        }
        expect(pushes).toEqual([])

        // Auto-fix stopped abnormally -> admin only, with adminReason included.
        await notifyBugReportUpdate(sender, store, ['kzz'], withFix, {
            status: 'needs_human',
            note: '自动修复请求人工接管',
            adminReason: 'Needs database schema change',
            source: 'system'
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]?.userId).toBe(kzz.id)
        expect(pushes[0]?.payload.title).toBe('自动修复需要人工接管')
        expect(pushes[0]?.payload.body).toContain('提交人：lee')
        expect(pushes[0]?.payload.body).toContain('Needs database schema change')

        // Fix PR opened -> awaiting_deploy -> admin only with PR number.
        pushes.length = 0
        await notifyBugReportUpdate(sender, store, ['kzz'], withFix, {
            status: 'awaiting_deploy',
            note: null,
            source: 'system'
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]?.userId).toBe(kzz.id)
        expect(pushes[0]?.payload.title).toBe('修复已就绪，待合并部署')
        expect(pushes[0]?.payload.body).toContain('PR #99')

        // Deployed -> reporter + duplicate follower, NOT admin.
        pushes.length = 0
        await notifyBugReportUpdate(sender, store, ['kzz'], withFix, {
            status: 'deployed',
            note: '刷新页面后生效',
            source: 'system'
        })
        expect(pushes.map((p) => [p.userId, p.payload.title, p.payload.data?.url])).toEqual([
            [lee.id, '已部署，刷新页面', `/settings/bug-reports?report=${encodeURIComponent(orig.id)}`],
            [lr.id, '已部署，刷新页面', `/settings/bug-reports?report=${encodeURIComponent(dup.id)}`]
        ])
        expect(pushes[0]?.payload.body).toContain('刷新页面后生效')
    })

    it('notifies only the primary reporter for needs_info/cannot_reproduce/duplicate and both reporter+followers for not_ours/closed', async () => {
        const store = new Store(':memory:')
        store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const lr = store.workspaceUsers.create({ namespace: 'default', name: 'lr', paths: ['/home/lr'] })
        const orig = createReport(store, { reporterId: lee.id, reporterName: 'lee', text: '页面打不开' })
        const dup = createReport(store, { reporterId: lr.id, reporterName: 'lr', text: '我也打不开' })
        store.bugReports.setTriage(dup.id, {
            classification: null, severity: null, summary: null,
            knownIssue: null, duplicateOf: orig.id, by: 'signature', at: 1, error: null
        })

        const { pushes, sender } = createPushRecorder()

        const reporterOnly: Array<[BugReportStatus, string]> = [
            ['needs_info', '是哪个页面？'],
            ['cannot_reproduce', '是在手机上吗？'],
            ['duplicate', '已有人报过同一个问题，进度会一起通知。']
        ]
        for (const [status, note] of reporterOnly) {
            pushes.length = 0
            await notifyBugReportUpdate(sender, store, ['kzz'], orig, { status, note, source: 'system' })
            expect(pushes.map((p) => p.userId)).toEqual([lee.id])
        }

        for (const status of ['not_ours', 'closed'] as const) {
            pushes.length = 0
            await notifyBugReportUpdate(sender, store, ['kzz'], orig, { status, note: '说明', source: 'system' })
            expect(pushes.map((p) => p.userId)).toEqual([lee.id, lr.id])
        }
    })

    it('notifies the reporter when an admin leaves a manual note with or without status change', async () => {
        const store = new Store(':memory:')
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const report = createReport(store, { reporterId: lee.id, reporterName: 'lee' })

        const { pushes, sender } = createPushRecorder()
        await notifyBugReportUpdate(sender, store, ['kzz'], report, {
            status: undefined,
            note: '下周排期加上 LaTeX 渲染',
            source: 'admin',
            actorUserId: kzz.id
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]).toMatchObject({
            userId: lee.id,
            payload: { title: '报告有新说明' }
        })
        expect(pushes[0]?.payload.body).toContain('下周排期加上 LaTeX 渲染')
    })

    it('avoids duplicate pushes when the reporter is also an admin, and skips self-actions', async () => {
        const store = new Store(':memory:')
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'alice', paths: ['/home/alice'] })
        const report = createReport(store, { reporterId: kzz.id, reporterName: 'kzz', text: '自己提的建议' })
        const sameUserDup = createReport(store, { reporterId: kzz.id, reporterName: 'kzz', text: '重复提了一次' })
        store.bugReports.setTriage(sameUserDup.id, {
            classification: null, severity: null, summary: null,
            knownIssue: null, duplicateOf: report.id, by: 'signature', at: 1, error: null
        })

        const { pushes, sender } = createPushRecorder()

        // Admin reports an issue -> enters needs_human: receives 1 admin push, no reporter duplicate.
        await notifyBugReportUpdate(sender, store, ['kzz'], report, {
            status: 'needs_human',
            note: '这是新功能建议，转给负责人排期。',
            source: 'system'
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]?.userId).toBe(kzz.id)
        expect(pushes[0]?.payload.data?.type).toBe('bug-report-admin')

        // Another admin moves kzz's report to needs_human AND leaves a note:
        // kzz is both admin and reporter -> still gets only 1 push; alice (actor) gets 0.
        pushes.length = 0
        await notifyBugReportUpdate(sender, store, ['kzz', 'alice'], report, {
            status: 'needs_human',
            note: '你确认一下方案',
            source: 'admin',
            actorUserId: alice.id
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]?.userId).toBe(kzz.id)
        expect(pushes[0]?.payload.data?.type).toBe('bug-report-admin')

        // Admin leaves a note on their own report -> self-action skipped.
        pushes.length = 0
        await notifyBugReportUpdate(sender, store, ['kzz'], report, {
            note: '自己记一笔',
            source: 'admin',
            actorUserId: kzz.id
        })
        expect(pushes).toEqual([])

        // Deployed when same user filed original + duplicate -> 1 push only.
        pushes.length = 0
        await notifyBugReportUpdate(sender, store, ['kzz'], report, {
            status: 'deployed',
            note: '刷新页面后生效',
            source: 'system'
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]?.userId).toBe(kzz.id)
        expect(pushes[0]?.payload.data?.type).toBe('bug-report')
    })

    it('never pushes admins on a forwarding edge hub and formats forwarded sourceHub on the center', async () => {
        const store = new Store(':memory:')
        const kzz = store.workspaceUsers.create({ namespace: 'default', name: 'kzz', paths: ['/home/kzz'] })
        const edgeReport = createReport(store, { reporterId: 'lr', reporterName: 'lr', sourceHub: '37.2', forwarding: 'sent' })
        const centerReport = createReport(store, { reporterId: null, reporterName: 'lr', sourceHub: '37.2', originId: edgeReport.id })

        const { pushes, sender } = createPushRecorder()
        await notifyAdmins(sender, edgeReport, { status: 'needs_human', note: null }, {
            workspaceUsers: store.workspaceUsers,
            admins: ['kzz']
        })
        expect(pushes).toEqual([])

        await notifyAdmins(sender, centerReport, { status: 'needs_human', note: '修复超时，交给管理员' }, {
            workspaceUsers: store.workspaceUsers,
            admins: ['kzz']
        })
        expect(pushes).toHaveLength(1)
        expect(pushes[0]?.userId).toBe(kzz.id)
        expect(pushes[0]?.payload.body).toContain('提交人：lr（37.2）')
        expect(pushes[0]?.payload.data?.url).toBe(`/settings/bug-reports?report=${encodeURIComponent(centerReport.id)}`)
    })

    it('handles triage errors, config_or_usage, and null/unmatched DUGONG_BUG_ADMINS cleanly', async () => {
        const store = new Store(':memory:')
        const lee = store.workspaceUsers.create({ namespace: 'default', name: 'lee', paths: ['/home/lee'] })
        const report = createReport(store, { reporterId: lee.id, reporterName: 'lee' })
        store.bugReports.setTriage(report.id, {
            classification: null, severity: null, summary: null,
            knownIssue: null, duplicateOf: null, by: 'model', at: 1, error: 'endpoint answered 401'
        })
        const failed = store.bugReports.get(report.id) as StoredBugReport

        const payload = buildAdminBugReportPush(failed, { status: 'needs_human', note: null, source: 'system' })
        expect(payload?.title).toBe('自动分诊失败，待处理')
        expect(payload?.body).toContain('分诊失败：endpoint answered 401')
        expect(buildBugReportPush(failed, { status: 'needs_human', note: null, source: 'system' })).toBeNull()

        // Unset DUGONG_BUG_ADMINS must not push lee (non-admin).
        const { pushes, sender } = createPushRecorder()
        await notifyBugReportUpdate(sender, store, null, failed, { status: 'needs_human', note: null, source: 'system' })
        expect(pushes).toEqual([])

        // notifyFollowers also skips internal statuses directly.
        await notifyFollowers(sender, [], failed, { status: 'awaiting_deploy', note: '管理员开了 PR，合并后部署', source: 'system' })
        expect(pushes).toEqual([])
    })
})
