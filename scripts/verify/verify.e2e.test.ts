import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBrowserExecutable } from './browser'
import { writeEvidenceManifest } from './evidence'
import { FORBIDDEN_ONLINE_PORTS } from './isolation'
import {
    callDriver,
    runDoctor,
    seedRunningEnvironment,
    startVerifyEnvironment,
    stopVerifyEnvironment
} from './lifecycle'
import { isPidAlive } from './processControl'
import { EvidenceManifestSchema, type AssertionRecord, type ScreenshotRecord, type VerifyState } from './types'

const tempRoot = mkdtempSync(join(tmpdir(), 'dg-verify-e2e-'))
const stateDir = join(tempRoot, 'state')
const evidenceDir = join(tempRoot, 'evidence')

afterAll(async () => {
    await stopVerifyEnvironment({ stateDir }).catch(() => {})
    rmSync(tempRoot, { recursive: true, force: true })
})

describe('dugong-verify end-to-end lifecycle', () => {
    it('runs up, doctor, goto, click, screenshot, assert, re-seed, evidence, and clean down', async () => {
        const browser = await resolveBrowserExecutable()
        expect(browser.path).toBeTruthy()

        let state: VerifyState | null = null
        let trackedHubPids: number[] = []
        let trackedWebPid: number | null = null
        let trackedDriverPid: number | null = null

        try {
            const started = await startVerifyEnvironment({
                stateDir,
                evidenceDir,
                instance: 'e2e-suite',
                mode: 'dev',
                seedPreset: 'pilot-lanes',
                pilotUsers: ['verify-pilot'],
                timeoutMs: 35_000
            })
            state = started.state
            trackedHubPids.push(state.hub.pid)
            trackedWebPid = state.web.pid
            trackedDriverPid = state.driver?.pid ?? null

            expect(FORBIDDEN_ONLINE_PORTS.has(state.hub.port)).toBe(false)
            expect(FORBIDDEN_ONLINE_PORTS.has(state.web.port)).toBe(false)
            expect(state.driver).not.toBeNull()

            const doctor = await runDoctor({ stateDir, instance: 'e2e-suite' })
            expect(doctor.ok).toBe(true)

            // Guard: goto must refuse online hub ports
            let rejectedOnline = false
            try {
                await callDriver(state, 'POST', '/goto', { target: 'http://127.0.0.1:3006/sessions' })
            } catch (error) {
                rejectedOnline = error instanceof Error && /reserved for online hub/i.test(error.message)
            }
            expect(rejectedOnline).toBe(true)

            const pilotUserId = started.seedResult?.workspaceUsers[0]?.id
            expect(pilotUserId).toBeTruthy()

            await callDriver(state, 'POST', '/goto', {
                target: '/sessions',
                workspaceUserId: pilotUserId,
                waitText: 'Pilot: CI Failure Card',
                timeoutMs: 20_000
            })

            const lanesShot = await callDriver<{ ok: boolean; screenshot: ScreenshotRecord }>(
                state,
                'POST',
                '/screenshot',
                { name: 'pilot-lanes' }
            )
            expect(existsSync(lanesShot.screenshot.path)).toBe(true)
            expect(lanesShot.screenshot.bytes).toBeGreaterThan(1000)

            await callDriver(state, 'POST', '/click', {
                text: 'Pilot: CI Failure Card',
                timeoutMs: 15_000
            })

            const assertRes = await callDriver<{ ok: boolean; assertion: AssertionRecord }>(
                state,
                'POST',
                '/assert',
                {
                    text: ['PR #101 CI failed'],
                    selector: ['[data-hapi-automation="ci"]'],
                    noConsoleErrors: true,
                    noPageErrors: true,
                    noFailedRequests: true,
                    noServerErrors: true,
                    timeoutMs: 15_000
                }
            )
            expect(assertRes.assertion.passed).toBe(true)

            // Runtime re-seed: restarts hub on same port so SessionCache & SQLite stay in sync
            const reseeded = await seedRunningEnvironment({
                state,
                preset: 'bug-reports',
                reset: true
            })
            state = reseeded.state
            trackedHubPids.push(state.hub.pid)

            await callDriver(state, 'POST', '/goto', {
                target: '/settings/bug-reports',
                workspaceUserId: null,
                waitText: 'Sidebar filter resets',
                timeoutMs: 20_000
            })

            const reportsAssert = await callDriver<{ ok: boolean; assertion: AssertionRecord }>(
                state,
                'POST',
                '/assert',
                {
                    text: ['Sidebar filter resets after switching between sessions.'],
                    noPageErrors: true,
                    noServerErrors: true,
                    timeoutMs: 15_000
                }
            )
            expect(reportsAssert.assertion.passed).toBe(true)

            const { path: manifestPath, manifest } = writeEvidenceManifest(state)
            expect(existsSync(manifestPath)).toBe(true)
            const reparsed = EvidenceManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')))
            expect(reparsed.summary.ok).toBe(true)
            expect(reparsed.summary.screenshotCount).toBe(1)
            expect(reparsed.summary.assertionFailed).toBe(0)
            expect(reparsed.summary.assertionPassed).toBeGreaterThanOrEqual(8)
            expect(reparsed.network.total).toBeGreaterThan(0)
            // Secrets must never leak into evidence.json
            expect(readFileSync(manifestPath, 'utf8')).not.toContain(state.hub.token)
        } finally {
            const down = await stopVerifyEnvironment({ stateDir, instance: 'e2e-suite', keepEvidence: true })
            expect(down.stopped).toBe(true)
        }

        for (const pid of trackedHubPids) {
            expect(isPidAlive(pid)).toBe(false)
        }
        if (trackedWebPid) {
            expect(isPidAlive(trackedWebPid)).toBe(false)
        }
        if (trackedDriverPid) {
            expect(isPidAlive(trackedDriverPid)).toBe(false)
        }
        expect(existsSync(join(stateDir, 'state.json'))).toBe(false)
    }, 45_000)
})
