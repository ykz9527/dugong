export type ConsoleTabId = 'dispatch' | 'reports' | 'automation' | 'knowledge' | 'system'

export interface ConsoleSubTab {
    id: string
    path: string
    labelKey: string
    pilotOnly?: boolean
    ownerOnly?: boolean
}

export interface ConsoleTab {
    id: ConsoleTabId
    path: string
    labelKey: string
    eyebrowKey: string
    titleKey: string
    leadKey: string
    pilotOnly?: boolean
    ownerOnly?: boolean
    adminOnly?: boolean
    /** Route prefixes that highlight this top-level section. */
    matchPaths: readonly string[]
    subTabs?: readonly ConsoleSubTab[]
}

export const consoleTabs: readonly ConsoleTab[] = [
    {
        id: 'dispatch',
        path: '/console',
        labelKey: 'console.tab.dispatch',
        eyebrowKey: 'console.dispatch.eyebrow',
        titleKey: 'console.dispatch.title',
        leadKey: 'console.dispatch.lead',
        matchPaths: ['/console', '/console/inbox'],
    },
    {
        id: 'reports',
        path: '/console/reports',
        labelKey: 'console.tab.reports',
        eyebrowKey: 'console.reports.eyebrow',
        titleKey: 'console.reports.title',
        leadKey: 'console.reports.lead',
        adminOnly: true,
        matchPaths: ['/console/reports', '/console/deploy'],
    },
    {
        id: 'automation',
        path: '/console/automation',
        labelKey: 'console.tab.automation',
        eyebrowKey: 'console.automation.eyebrow',
        titleKey: 'console.automation.title',
        leadKey: 'console.automation.lead',
        pilotOnly: true,
        matchPaths: ['/console/automation', '/console/triggers', '/console/gardener'],
        subTabs: [
            { id: 'overview', path: '/console/automation', labelKey: 'console.automation.sub.overview' },
            { id: 'triggers', path: '/console/triggers', labelKey: 'console.automation.sub.triggers', ownerOnly: true },
            { id: 'gardener', path: '/console/gardener', labelKey: 'console.automation.sub.gardener' },
        ],
    },
    {
        id: 'knowledge',
        path: '/console/knowledge',
        labelKey: 'console.tab.knowledge',
        eyebrowKey: 'console.knowledge.eyebrow',
        titleKey: 'console.knowledge.title',
        leadKey: 'console.knowledge.lead',
        matchPaths: ['/console/knowledge', '/console/skills', '/console/trust'],
        subTabs: [
            { id: 'overview', path: '/console/knowledge', labelKey: 'console.knowledge.sub.overview' },
            { id: 'skills', path: '/console/skills', labelKey: 'console.knowledge.sub.skills' },
            { id: 'trust', path: '/console/trust', labelKey: 'console.knowledge.sub.trust', pilotOnly: true },
        ],
    },
    {
        id: 'system',
        path: '/console/machines',
        labelKey: 'console.tab.system',
        eyebrowKey: 'console.system.eyebrow',
        titleKey: 'console.system.title',
        leadKey: 'console.system.lead',
        matchPaths: ['/console/system', '/console/machines', '/console/usage'],
        subTabs: [
            { id: 'machines', path: '/console/machines', labelKey: 'console.system.sub.machines' },
            { id: 'usage', path: '/console/usage', labelKey: 'console.system.sub.usage', ownerOnly: true },
        ],
    },
]

function normalizePath(pathname: string): string {
    return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
}

export function getConsoleTab(pathname: string): ConsoleTab {
    const normalized = normalizePath(pathname)
    for (const tab of consoleTabs) {
        if (tab.id === 'dispatch') continue
        if (tab.matchPaths.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) {
            return tab
        }
    }
    return consoleTabs[0]
}

export function isConsoleSubTabActive(pathname: string, subTab: ConsoleSubTab): boolean {
    const normalized = normalizePath(pathname)
    return normalized === subTab.path || normalized.startsWith(`${subTab.path}/`)
}
