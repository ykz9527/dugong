import { describe, expect, it } from 'bun:test'
import type { OneShotPromptFlavor, TaskAutoReviewFinding, TaskPullRequest, TaskSpawnConfig } from '@hapi/protocol'
import { Store, type StoredTask } from '../store'
import { AUTO_REVIEW_REWORK_LIMIT, AutoReviewUnavailableError, isProviderUnavailableReply, TaskAutoReviewService } from './taskAutoReview'
import { DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR, FALLBACK_AGY_REVIEW_MODEL } from './taskAutoReviewPrompt'

const PULL: TaskPullRequest = {
    url: 'https://github.com/acme/widget/pull/7', number: 7, state: 'open', title: 'Fix it', headBranch: 'b', baseBranch: 'main',
    isDraft: false, mergeable: true, checks: 'passing', checkedAt: 1, headSha: 'aaaaaaa1111'
}
const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n'

const answer = (...severities: Array<'major' | 'minor'>) => JSON.stringify({
    summary: 'Changes a.ts',
    findings: severities.map((severity, index) => ({ severity, file: 'a.ts', line: 1, title: `Issue ${index}`, detail: `Detail ${index}` }))
})

function setup(
    store: Store = new Store(':memory:'),
    overrides: { flavorOverride?: OneShotPromptFlavor; modelOverride?: string } = {}
) {
    const calls: Array<{ flavor: OneShotPromptFlavor; model: string; prompt: string }> = []
    const delivered: Array<{ text: string; kind: string }> = []
    const escalated: string[] = []
    let diffReads = 0
    const state = {
        reply: answer() as string | Error | ((req: { flavor: OneShotPromptFlavor; model: string; prompt: string }) => string | Error),
        ruleFindings: [] as TaskAutoReviewFinding[] | Error,
        deliverable: true,
        now: 1_000
    }
    const service = new TaskAutoReviewService({
        store,
        readDiff: async () => {
            diffReads += 1
            return { outcome: 'ok', value: DIFF }
        },
        complete: async ({ flavor, model, prompt }) => {
            calls.push({ flavor, model, prompt })
            const next = typeof state.reply === 'function' ? state.reply({ flavor, model, prompt }) : state.reply
            if (next instanceof Error) throw next
            return next
        },
        checkRules: async () => {
            if (state.ruleFindings instanceof Error) throw state.ruleFindings
            return state.ruleFindings
        },
        deliver: async (_task, text, kind) => {
            if (!state.deliverable) return false
            delivered.push({ text, kind })
            return true
        },
        escalate: (_task, message) => { escalated.push(message) },
        flavorOverride: overrides.flavorOverride,
        modelOverride: overrides.modelOverride,
        now: () => state.now,
        log: () => {}
    })
    const card = (column: 'review' | 'running' = 'review', spawn: TaskSpawnConfig = { flavor: 'claude' }): StoredTask => {
        const task = store.tasks.create({ namespace: 'default', title: 'Fix it', prompt: 'make a.ts say y', workdir: '/home/kai/w', machineId: 'm', spawn })
        return store.tasks.move(task.id, 'default', column) ?? task
    }
    return { store, service, calls, delivered, escalated, state, card, getDiffReads: () => diffReads }
}

describe('TaskAutoReviewService', () => {
    it('reviews a card in review once per commit, with a cross-family model', async () => {
        const { store, service, calls, card } = setup()
        const task = card()

        await service.consider(task, PULL)
        await service.consider(task, PULL)

        expect(calls).toHaveLength(1)
        expect(calls[0].flavor).toBe('agy')
        expect(calls[0].model).toBe(DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy)
        expect(calls[0].prompt).toContain('make a.ts say y')
        const stored = store.taskAutoReviews.get(task.id, PULL.headSha as string)
        expect(stored?.summary).toBe('Changes a.ts')
        expect(stored?.model).toBe(DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy)

        await service.consider(task, { ...PULL, headSha: 'bbbbbbb2222' })
        expect(calls).toHaveLength(2)

        const agyTask = card('review', { flavor: 'agy', model: 'gemini-4-neon-xhigh' })
        await service.consider(agyTask, PULL)
        expect(calls[2].flavor).toBe('claude')
        expect(calls[2].model).toBe('opus')
    })

    it('leaves working cards and drafts alone', async () => {
        const { service, calls, card } = setup()
        await service.consider(card('running'), PULL)
        await service.consider(card(), { ...PULL, isDraft: true })
        await service.consider(card(), { ...PULL, state: 'merged' })
        expect(calls).toHaveLength(0)
    })

    it('sends only major findings back, once, and not again after a restart', async () => {
        const { store, service, delivered, state, card } = setup()
        state.reply = answer('major', 'minor')
        const task = card()

        await service.consider(task, PULL)
        await service.consider(task, PULL)
        expect(delivered).toHaveLength(1)
        expect(delivered[0].kind).toBe('autoreview')
        expect(delivered[0].text).toContain('Issue 0')
        expect(delivered[0].text).not.toContain('Issue 1')

        const restarted = setup(store)
        await restarted.service.consider(task, PULL)
        expect(restarted.calls).toHaveLength(0)
        expect(restarted.delivered).toHaveLength(0)
    })

    it('keeps minor findings on the card only', async () => {
        const { service, delivered, state, card } = setup()
        state.reply = answer('minor')
        await service.consider(card(), PULL)
        expect(delivered).toHaveLength(0)
    })

    it('retries sending back until it is delivered', async () => {
        const { service, calls, delivered, state, card } = setup()
        state.reply = answer('major')
        state.deliverable = false
        const task = card()
        await service.consider(task, PULL)
        state.deliverable = true
        await service.consider(task, PULL)
        expect(calls).toHaveLength(1)
        expect(delivered).toHaveLength(1)
    })

    it('waits when nothing can answer, and tries again later', async () => {
        const { store, service, calls, state, card, getDiffReads } = setup()
        state.reply = new AutoReviewUnavailableError('no runner', { scope: 'all' })
        const task = card()
        await service.consider(task, PULL)
        expect(store.taskAutoReviews.list(task.id)).toEqual([])
        expect(calls).toHaveLength(1)
        expect(getDiffReads()).toBe(1)

        state.reply = answer()
        await service.consider(task, PULL)
        expect(calls).toHaveLength(1)
        expect(getDiffReads()).toBe(1)
        state.now += 11 * 60_000
        await service.consider(task, PULL)
        expect(calls).toHaveLength(2)
        expect(store.taskAutoReviews.list(task.id)).toHaveLength(1)
    })

    it('falls back to secondary flavor with per-flavor cooldown when primary flavor is unavailable', async () => {
        const { store, service, calls, state, card } = setup()
        state.reply = ({ flavor }) => (
            flavor === 'agy'
                ? new AutoReviewUnavailableError('agy OAuth token not found')
                : answer()
        )
        const task = card('review', { flavor: 'claude', model: 'opus' })

        // First commit: tries agy, falls back to claude/sonnet, cools down agy only.
        await service.consider(task, PULL)
        expect(calls.map((c) => `${c.flavor}/${c.model}`)).toEqual([
            `agy/${DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy}`,
            'claude/sonnet'
        ])
        expect(store.taskAutoReviews.get(task.id, PULL.headSha as string)?.model).toBe('sonnet')

        // Second commit within cooldown skips agy and goes straight to claude/sonnet.
        await service.consider(task, { ...PULL, headSha: 'bbbbbbb2222' })
        expect(calls.map((c) => `${c.flavor}/${c.model}`)).toEqual([
            `agy/${DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy}`,
            'claude/sonnet',
            'claude/sonnet'
        ])

        // After cooldown expires and agy recovers, primary cross-family agy is used again.
        state.now += 11 * 60_000
        state.reply = answer()
        await service.consider(task, { ...PULL, headSha: 'ccccccc3333' })
        expect(calls[3]).toMatchObject({ flavor: 'agy', model: DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy })
        expect(store.taskAutoReviews.get(task.id, 'ccccccc3333')?.model).toBe(DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy)
    })

    it('falls back from claude to agy for codex cards when claude hits quota, and respects explicit overrides', async () => {
        const { store, service, calls, state, card } = setup()
        state.reply = ({ flavor }) => (
            flavor === 'claude'
                ? new AutoReviewUnavailableError('Claude weekly quota exhausted')
                : answer()
        )
        const codexTask = card('review', { flavor: 'codex' })
        await service.consider(codexTask, PULL)
        expect(calls.map((c) => `${c.flavor}/${c.model}`)).toEqual([
            'claude/opus',
            `agy/${DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy}`
        ])
        expect(store.taskAutoReviews.get(codexTask.id, PULL.headSha as string)?.model).toBe(DEFAULT_AUTO_REVIEW_MODEL_BY_FLAVOR.agy)

        // Explicit flavor override does not silently fall back to another vendor.
        const pinned = setup(new Store(':memory:'), { flavorOverride: 'agy' })
        pinned.state.reply = new AutoReviewUnavailableError('agy down')
        const pinnedTask = pinned.card('review', { flavor: 'claude' })
        await pinned.service.consider(pinnedTask, PULL)
        expect(pinned.calls).toHaveLength(1)
        expect(pinned.calls[0].flavor).toBe('agy')
        expect(pinned.store.taskAutoReviews.list(pinnedTask.id)).toEqual([])
    })

    it('gives up on a commit whose diff GitHub will not serve, but retries a network error', async () => {
        const store = new Store(':memory:')
        const { card } = setup(store)
        const outcomes: Array<'rejected' | 'network-error'> = ['network-error', 'rejected']
        let reads = 0
        const service = new TaskAutoReviewService({
            store,
            readDiff: async () => {
                reads += 1
                return { outcome: outcomes.shift() ?? 'rejected', message: 'no' }
            },
            complete: async () => { throw new Error('no review expected') },
            deliver: async () => true,
            escalate: () => {},
            log: () => {}
        })
        const task = card()
        await service.consider(task, PULL)
        expect(store.taskAutoReviews.list(task.id)).toEqual([])
        await service.consider(task, PULL)
        await service.consider(task, PULL)
        expect(reads).toBe(2)
        expect(store.taskAutoReviews.get(task.id, PULL.headSha as string)?.outcome).toBe('failed')
    })

    it('records an unusable answer as failed and does not ask again for that commit', async () => {
        const { store, service, calls, state, card } = setup()
        state.reply = 'I think it is fine.'
        const task = card()
        await service.consider(task, PULL)
        await service.consider(task, PULL)
        expect(calls).toHaveLength(2)
        expect(store.taskAutoReviews.get(task.id, PULL.headSha as string)?.outcome).toBe('failed')
    })

    it('treats plain-text quota limit replies as flavor unavailability and falls back immediately', async () => {
        expect(isProviderUnavailableReply("You've hit your weekly limit · resets Dec 21, 6am (America/Los_Angeles)")).toBe(true)
        expect(isProviderUnavailableReply('I found a bug: this endpoint has no rate limit check.')).toBe(false)

        const { store, service, calls, state, card } = setup()
        state.reply = ({ flavor }) => (
            flavor === 'claude'
                ? "You've hit your weekly limit · resets Dec 21, 6am (America/Los_Angeles)"
                : answer('minor')
        )
        const agyTask = card('review', { flavor: 'agy', model: 'gemini-4-neon-xhigh' })

        await service.consider(agyTask, PULL)
        expect(calls.map((c) => `${c.flavor}/${c.model}`)).toEqual([
            'claude/opus',
            `agy/${FALLBACK_AGY_REVIEW_MODEL}`
        ])
        const stored = store.taskAutoReviews.get(agyTask.id, PULL.headSha as string)
        expect(stored?.outcome).toBe('ok')
        expect(stored?.model).toBe(FALLBACK_AGY_REVIEW_MODEL)
        expect(stored?.findings).toHaveLength(1)
    })

    it(`stops sending back after ${AUTO_REVIEW_REWORK_LIMIT} rounds, says so once, and a clean review resets it`, async () => {
        const { service, delivered, escalated, state, card } = setup()
        state.reply = answer('major')
        const task = card()
        for (let round = 0; round < AUTO_REVIEW_REWORK_LIMIT + 2; round += 1) {
            await service.consider(task, { ...PULL, headSha: `sha${round}` })
        }
        expect(delivered).toHaveLength(AUTO_REVIEW_REWORK_LIMIT)
        expect(escalated).toHaveLength(1)

        state.reply = answer()
        await service.consider(task, { ...PULL, headSha: 'clean' })
        state.reply = answer('major')
        await service.consider(task, { ...PULL, headSha: 'again' })
        expect(delivered).toHaveLength(AUTO_REVIEW_REWORK_LIMIT + 1)
    })

    it('merges deterministic rule findings into the card review and sends major rule hits back', async () => {
        const { store, service, delivered, state, card } = setup()
        state.reply = answer('minor')
        state.ruleFindings = [
            {
                severity: 'major',
                file: 'hub/src/worker.ts',
                line: 3,
                title: 'Unscoped pkill process termination',
                detail: 'Kill by PID. [ast-grep: no-unscoped-pkill]'
            },
            {
                severity: 'minor',
                file: 'web/src/components/A.tsx',
                line: 5,
                title: 'Hardcoded color in class name',
                detail: 'Use tokens. [ast-grep: web-no-hardcoded-color-class]'
            }
        ]
        const task = card()

        await service.consider(task, PULL)

        const stored = store.taskAutoReviews.get(task.id, PULL.headSha as string)
        expect(stored?.outcome).toBe('ok')
        expect(stored?.findings).toHaveLength(3)
        expect(stored?.findings[0].severity).toBe('major')
        expect(stored?.findings[0].title).toBe('Unscoped pkill process termination')
        expect(delivered).toHaveLength(1)
        expect(delivered[0].text).toContain('Unscoped pkill process termination')
        expect(delivered[0].text).not.toContain('Hardcoded color in class name')
    })

    it('keeps minor rule hits on the card only and degrades cleanly if rule checking throws', async () => {
        const { store, service, delivered, state, card } = setup()
        state.reply = answer()
        state.ruleFindings = [
            {
                severity: 'minor',
                file: 'web/src/components/A.tsx',
                line: 5,
                title: 'Arbitrary border radius',
                detail: 'Use rounded-full or 0. [ast-grep: web-no-arbitrary-radius]'
            }
        ]
        const task = card()
        await service.consider(task, PULL)
        expect(delivered).toHaveLength(0)
        expect(store.taskAutoReviews.get(task.id, PULL.headSha as string)?.findings).toHaveLength(1)

        state.ruleFindings = new Error('boom')
        await service.consider(task, { ...PULL, headSha: 'bbbbbbb2222' })
        expect(store.taskAutoReviews.get(task.id, 'bbbbbbb2222')?.outcome).toBe('ok')
    })

    it('skips delivering a completed review when the PR merged or advanced to a newer commit mid-review', async () => {
        const { store, service, delivered, state, card } = setup()
        const task = card()
        store.tasks.setPullRequest(task.id, 'default', PULL)
        state.reply = () => {
            // Simulate PR advancing while the reviewer model was running.
            store.tasks.setPullRequest(task.id, 'default', { ...PULL, headSha: 'newer-sha-999' })
            return JSON.stringify({
                summary: 'Found a major issue',
                findings: [{ severity: 'major', file: 'a.ts', line: 10, title: 'Null deref', detail: 'Guard null.' }]
            })
        }

        await service.consider(task, PULL)
        expect(delivered).toHaveLength(0)
        expect(store.taskAutoReviews.get(task.id, PULL.headSha as string)?.outcome).toBe('ok')
    })
})
