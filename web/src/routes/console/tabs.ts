export const consoleTabs = [
    { id: 'overview', path: '/console', labelKey: 'console.tab.overview', titleKey: 'console.overview.title' },
    { id: 'inbox', path: '/console/inbox', labelKey: 'console.tab.inbox', titleKey: 'console.inbox.title', pilotOnly: true },
    { id: 'usage', path: '/console/usage', labelKey: 'console.tab.usage', titleKey: 'settings.usage.title', ownerOnly: true },
    { id: 'trust', path: '/console/trust', labelKey: 'console.tab.trust', titleKey: 'settings.trust.title', pilotOnly: true },
    { id: 'skills', path: '/console/skills', labelKey: 'console.tab.skills', titleKey: 'settings.skills.title' },
    { id: 'triggers', path: '/console/triggers', labelKey: 'console.tab.triggers', titleKey: 'console.triggers.title', pilotOnly: true, ownerOnly: true },
    { id: 'gardener', path: '/console/gardener', labelKey: 'console.tab.gardener', titleKey: 'console.gardener.title', pilotOnly: true },
    { id: 'machines', path: '/console/machines', labelKey: 'console.tab.machines', titleKey: 'settings.machines.title' },
    { id: 'deploy', path: '/console/deploy', labelKey: 'console.tab.deploy', titleKey: 'console.deploy.title' },
    { id: 'map', path: '/console/map', labelKey: 'console.tab.map', titleKey: 'console.map.title', pilotOnly: true },
] as const

export type ConsoleTab = typeof consoleTabs[number]
export type ConsoleTabId = ConsoleTab['id']

export function getConsoleTab(pathname: string): ConsoleTab {
    const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
    for (const tab of consoleTabs) {
        if (tab.id === 'overview') continue
        if (normalized === tab.path || normalized.startsWith(`${tab.path}/`)) {
            return tab
        }
    }
    return consoleTabs[0]
}
