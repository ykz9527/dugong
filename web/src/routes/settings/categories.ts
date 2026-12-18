export const settingsCategories = [
    { id: 'general', path: '/settings/general', titleKey: 'settings.general.title' },
    { id: 'display', path: '/settings/display', titleKey: 'settings.display.title' },
    { id: 'chat', path: '/settings/chat', titleKey: 'settings.chat.title' },
    { id: 'voice', path: '/settings/voice', titleKey: 'settings.voice.title' },
    { id: 'machines', path: '/settings/machines', titleKey: 'settings.machines.title' },
    { id: 'skills', path: '/settings/skills', titleKey: 'settings.skills.title' },
    { id: 'git-host', path: '/settings/git-host', titleKey: 'settings.gitHost.title' },
    { id: 'storage', path: '/settings/storage', titleKey: 'settings.storage.title' },
    { id: 'usage', path: '/settings/usage', titleKey: 'settings.usage.title' },
    { id: 'trust', path: '/settings/trust', titleKey: 'settings.trust.title' },
    { id: 'bug-reports', path: '/settings/bug-reports', titleKey: 'bugReport.settingsTitle' },
    { id: 'about', path: '/settings/about', titleKey: 'settings.about.title' },
] as const

export type SettingsCategory = typeof settingsCategories[number]

export function getSettingsCategory(pathname: string): SettingsCategory | undefined {
    return settingsCategories.find((category) => pathname === category.path || pathname.startsWith(`${category.path}/`))
}
