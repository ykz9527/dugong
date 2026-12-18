import { describe, expect, it } from 'bun:test'
import {
    checkFeatureMapIntegrity,
    checkRouteChangeReminder,
    extractRoutesFromRouterSource,
    parseFeatureDoc
} from './featureMap'

describe('verification feature map', () => {
    it('covers every route in web/src/router.tsx with 19 complete feature docs and 5 journeys', () => {
        const result = checkFeatureMapIntegrity()
        expect(result.errors).toEqual([])
        expect(result.ok).toBe(true)
        expect(result.featureCount).toBe(19)
        expect(result.journeyCount).toBeGreaterThanOrEqual(5)
        expect(result.uncoveredRoutes).toEqual([])
        expect(result.routerRoutes.length).toBeGreaterThanOrEqual(20)
    })

    it('detects missing fixed sections in a feature doc', () => {
        const parsed = parseFeatureDoc('broken.md', [
            '---',
            'id: broken',
            'routes:',
            '  - /demo',
            '---',
            '# Demo',
            '## 子功能',
            'ok'
        ].join('\n'))
        expect(parsed.id).toBe('broken')
        expect(parsed.routes).toEqual(['/demo'])
        expect(parsed.missingSections).toEqual(['## 怎么到达', '## 怎么驱动', '## 哪里容易骗人'])
    })

    it('extracts nested routes cleanly from createRoute declarations', () => {
        const sample = `
            const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/' })
            const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings' })
            const voiceRoute = createRoute({ getParentRoute: () => settingsRoute, path: 'voice/voices' })
        `
        expect(extractRoutesFromRouterSource(sample)).toEqual([
            '/',
            '/settings',
            '/settings/voice/voices'
        ])
    })

    it('reminds when web routes change without updating docs/verify', () => {
        const warn = checkRouteChangeReminder(['web/src/routes/settings/machines.tsx', 'hub/src/pilot.ts'])
        expect(warn.shouldRemind).toBe(true)
        expect(warn.changedRouteFiles).toEqual(['web/src/routes/settings/machines.tsx'])

        const updated = checkRouteChangeReminder([
            'web/src/routes/settings/machines.tsx',
            'docs/verify/references/features/14-settings-machines.md'
        ])
        expect(updated.shouldRemind).toBe(false)

        const testsOnly = checkRouteChangeReminder(['web/src/routes/settings/machines.test.tsx'])
        expect(testsOnly.shouldRemind).toBe(false)
    })
})
