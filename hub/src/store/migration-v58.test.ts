import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('schema migration v57 to v58', () => {
    it('creates assistant_proposals and assistant_proactive_state idempotently, preserves wake cap across restarts, and cascades on user delete', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dugong-migration-v58-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'dugong.db')

        const seeded = new Store(dbPath)
        const alice = seeded.workspaceUsers.create({
            namespace: 'default',
            name: 'Alice',
            paths: ['/workspace/demo-app']
        })
        const bob = seeded.workspaceUsers.create({
            namespace: 'default',
            name: 'Bob',
            paths: ['/workspace/other-app']
        })
        seeded.close()

        // Simulate a v57 database before assistant_proposals / assistant_proactive_state existed.
        const raw = new Database(dbPath)
        raw.exec(`
            DROP TABLE IF EXISTS assistant_proposals;
            DROP TABLE IF EXISTS assistant_proactive_state;
            PRAGMA user_version = 57;
        `)
        raw.close()

        // First migration run: v57 -> v58.
        const migrated = new Store(dbPath)
        const now = 1_700_000_000_000

        // Create proposal + open dedupe.
        const first = migrated.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            kind: 'batch_merge',
            severity: 'attention',
            title: 'Merge 2 green PRs',
            summary: 'Merge PR #12 and PR #13 in demo-app',
            rationale: 'Both PRs passed CI with no major findings.',
            action: { type: 'batch_merge', taskIds: ['t-1', 't-2'] },
            dedupeKey: 'batch_merge:demo-app:t-1,t-2',
            sourceTrigger: 'event',
            now
        })
        expect(first.created).toBe(true)
        expect(first.deduped).toBe(false)
        expect(first.proposal.status).toBe('open')

        const dupOpen = migrated.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            kind: 'batch_merge',
            severity: 'attention',
            title: 'Duplicate merge',
            summary: 'Should dedupe',
            rationale: 'Same dedupe key while open',
            action: { type: 'batch_merge', taskIds: ['t-1', 't-2'] },
            dedupeKey: 'batch_merge:demo-app:t-1,t-2',
            now: now + 10_000
        })
        expect(dupOpen.created).toBe(false)
        expect(dupOpen.deduped).toBe(true)
        expect(dupOpen.dedupeReason).toBe('open')
        expect(dupOpen.proposal.id).toBe(first.proposal.id)

        // Reject + cooldown dedupe.
        const rejected = migrated.assistantProposals.updateDecision(
            first.proposal.id,
            'default',
            'rejected',
            { decisionNote: 'Wait for release window', now: now + 20_000 }
        )
        expect(rejected?.status).toBe('rejected')
        expect(rejected?.decisionNote).toBe('Wait for release window')

        const dupRejected = migrated.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: alice.id,
            kind: 'batch_merge',
            severity: 'attention',
            title: 'Retry too soon',
            summary: 'Blocked by reject cooldown',
            rationale: 'Should be suppressed',
            action: { type: 'batch_merge', taskIds: ['t-1', 't-2'] },
            dedupeKey: 'batch_merge:demo-app:t-1,t-2',
            now: now + 60_000
        })
        expect(dupRejected.created).toBe(false)
        expect(dupRejected.deduped).toBe(true)
        expect(dupRejected.dedupeReason).toBe('rejected')

        // Persistent daily wake quota.
        const w1 = migrated.assistantProposals.tryConsumeWake('default', alice.id, 2, '2026-12-31', 'event', now)
        const w2 = migrated.assistantProposals.tryConsumeWake('default', alice.id, 2, '2026-12-31', 'heartbeat', now + 1000)
        const w3 = migrated.assistantProposals.tryConsumeWake('default', alice.id, 2, '2026-12-31', 'event', now + 2000)
        expect(w1.allowed).toBe(true)
        expect(w1.state.wakesToday).toBe(1)
        expect(w2.allowed).toBe(true)
        expect(w2.state.wakesToday).toBe(2)
        expect(w3.allowed).toBe(false)
        expect(w3.state.wakesToday).toBe(2)

        // Create a proposal for Bob to test expiry & cascade.
        const bobProp = migrated.assistantProposals.create({
            namespace: 'default',
            workspaceUserId: bob.id,
            kind: 'custom',
            severity: 'info',
            title: 'Bob task',
            summary: 'Check lint',
            rationale: 'Routine',
            action: { type: 'custom', instruction: 'Run lint' },
            expiresAt: now + 5_000,
            now
        })
        expect(bobProp.created).toBe(true)
        migrated.close()

        // Re-run migration idempotently & verify persistence across Hub restart.
        const rerun = new Database(dbPath)
        rerun.exec('PRAGMA user_version = 57;')
        rerun.close()

        const reopened = new Store(dbPath)
        const afterRestartBlocked = reopened.assistantProposals.tryConsumeWake('default', alice.id, 2, '2026-12-31', 'event', now + 3000)
        expect(afterRestartBlocked.allowed).toBe(false)
        expect(afterRestartBlocked.state.wakesToday).toBe(2)

        // Next day resets budget.
        const nextDay = reopened.assistantProposals.tryConsumeWake('default', alice.id, 2, '2027-01-01', 'heartbeat', now + 86_400_000)
        expect(nextDay.allowed).toBe(true)
        expect(nextDay.state.wakesToday).toBe(1)

        // Expiry marks stale open proposals expired.
        expect(reopened.assistantProposals.expireStale(now + 10_000)).toBe(1)
        expect(reopened.assistantProposals.get(bobProp.proposal.id, 'default')?.status).toBe('expired')

        // Cascade delete when workspace user is deleted.
        reopened.workspaceUsers.delete(alice.id, 'default')
        expect(reopened.assistantProposals.listByUser('default', alice.id)).toEqual([])
        expect(reopened.assistantProposals.getProactiveState('default', alice.id)).toBeNull()
        reopened.close()

        const check = new Database(dbPath)
        expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
        check.close()
    })
})
