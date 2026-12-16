import { describe, expect, it } from 'bun:test'
import type { TaskPullRequest } from '@hapi/protocol'
import { createPilot } from '../pilot'
import { Store } from '../store'
import type { SyncEvent } from './syncEngine'
import { TaskPrSync, extractPullRequestUrls } from './taskPrSync'
import type { TaskReviewResult, TaskReviewService } from './taskReview'

const PR_URL = 'https://github.com/acme/widget/pull/7'

const agent = (content: unknown) => ({ role: 'agent', content })
const human = (text: string) => ({ role: 'user', content: { type: 'text', text } })

/** What a `gh pr create` Bash call looks like coming back from the agent. */
const claudeToolResult = agent({
    type: 'output',
    data: { type: 'user', message: { content: [{ type: 'tool_result', content: `Creating pull request for agent/own-branch\n\n${PR_URL}\n` }] } }
})
const codexToolResult = agent({ type: 'codex', data: { type: 'tool-call-result', output: `${PR_URL}\n` } })

describe('extractPullRequestUrls', () => {
    it('finds the PR URL that gh prints, in any agent\'s output', () => {
        expect(extractPullRequestUrls(claudeToolResult)).toEqual([PR_URL])
        expect(extractPullRequestUrls(codexToolResult)).toEqual([PR_URL])
    })

    it('ignores links mentioned in prose and anything a person typed', () => {
        expect(extractPullRequestUrls(agent({ type: 'text', text: `Like ${PR_URL} did, I fixed it.` }))).toEqual([])
        expect(extractPullRequestUrls(human(PR_URL))).toEqual([])
        expect(extractPullRequestUrls(agent({ type: 'text', text: 'https://github.com/acme/widget/pull/new/branch' }))).toEqual([])
    })
})

type Review = Pick<TaskReviewService, 'adoptPullRequest' | 'refreshPullRequest'>

function setup(options: { refresh?: Review['refreshPullRequest'] } = {}) {
    const store = new Store(':memory:')
    store.workspaceUsers.create({ namespace: 'default', name: 'Kai', paths: ['/home/kai'] })
    const pilot = createPilot(store.workspaceUsers, ['Kai'])
    const adopted: Array<[string, string]> = []
    const refreshed: string[] = []
    const ok = { outcome: 'ok', value: {} as TaskPullRequest } as const
    const review: Review = {
        adoptPullRequest: async (taskId, _namespace, url) => { adopted.push([taskId, url]); return ok },
        refreshPullRequest: options.refresh ?? (async (taskId) => { refreshed.push(taskId); return ok })
    }
    const sync = new TaskPrSync({ store, pilot, review, log: () => {} })

    const card = (workdir: string, pull: Partial<TaskPullRequest> | null, sessionId?: string) => {
        const task = store.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir, machineId: 'm', spawn: { flavor: 'claude' } })
        if (sessionId) {
            store.sessions.getOrCreateSession(sessionId, { path: workdir, host: 'box' }, null, 'default', undefined, undefined, undefined, sessionId)
            store.tasks.startRun({ taskId: task.id, namespace: 'default', origin: 'user', sessionId, branch: 'b', worktreePath: null })
        }
        if (pull) {
            store.tasks.setPullRequest(task.id, 'default', {
                url: PR_URL, number: 7, state: 'open', title: 't', headBranch: 'b', baseBranch: 'main',
                isDraft: false, mergeable: null, checks: null, checkedAt: 1, ...pull
            })
        }
        return task
    }
    return { store, sync, adopted, refreshed, card }
}

const message = (sessionId: string, content: unknown) =>
    ({ type: 'message-received', sessionId, message: { id: 'm1', seq: 1, localId: null, content, createdAt: 1 } }) as unknown as SyncEvent

describe('TaskPrSync', () => {
    it('claims a PR the agent opened on a pilot card, and only there', async () => {
        const { sync, adopted, card } = setup()
        const mine = card('/home/kai/repo', null, 'sess-kai')
        card('/home/ming/repo', null, 'sess-ming')

        sync.handleEvent(message('sess-kai', claudeToolResult))
        sync.handleEvent(message('sess-ming', claudeToolResult))
        await Bun.sleep(0)

        expect(adopted).toEqual([[mine.id, PR_URL]])
    })

    it('polls open PRs on pilot cards only', async () => {
        const { sync, refreshed, card } = setup()
        const open = card('/home/kai/a', { state: 'open' })
        card('/home/kai/b', { state: 'merged' })
        card('/home/kai/c', null)
        card('/home/ming/d', { state: 'open' })

        await sync.poll()
        expect(refreshed).toEqual([open.id])
    })

    it('pauses on a rate limit and resumes once it lifts', async () => {
        const calls: string[] = []
        const limited: TaskReviewResult<TaskPullRequest> = { outcome: 'rate-limited', message: 'slow down', retryAt: Date.now() + 60_000 }
        const { sync, card, store } = setup({ refresh: async (taskId) => { calls.push(taskId); return limited } })
        card('/home/kai/a', { state: 'open' })
        card('/home/kai/b', { state: 'open' })

        await sync.poll()
        await sync.poll()
        // One call, then nothing until the limit lifts; the snapshots are untouched.
        expect(calls).toHaveLength(1)
        expect(store.tasks.list('default').every((task) => (task.pullRequest as TaskPullRequest).checkedAt === 1)).toBe(true)
    })

    it('does nothing when the pilot is off', async () => {
        const store = new Store(':memory:')
        const refreshed: string[] = []
        const sync = new TaskPrSync({
            store,
            pilot: createPilot(store.workspaceUsers, []),
            review: {
                adoptPullRequest: async () => { throw new Error('no claim expected') },
                refreshPullRequest: async (taskId) => { refreshed.push(taskId); return { outcome: 'task-not-found' } }
            }
        })
        sync.start()
        sync.handleEvent(message('sess', claudeToolResult))
        await sync.poll()
        sync.stop()
        expect(refreshed).toEqual([])
    })
})
