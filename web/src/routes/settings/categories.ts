export type SettingsCategoryGroup = 'preferences' | 'system'

export const settingsCategories = [
    { id: 'general', path: '/settings/general', titleKey: 'settings.general.title', group: 'preferences' },
    { id: 'chat', path: '/settings/chat', titleKey: 'settings.chat.title', group: 'preferences' },
    { id: 'connections', path: '/settings/connections', titleKey: 'settings.connections.title', group: 'system' },
    { id: 'about', path: '/settings/about', titleKey: 'settings.about.title', group: 'system' },
] as const

export type SettingsCategory = typeof settingsCategories[number]
export type SettingsCategoryId = SettingsCategory['id']

export function getSettingsCategory(pathname: string): SettingsCategory | undefined {
    if (pathname === '/settings/voice' || pathname.startsWith('/settings/voice/')) {
        return settingsCategories.find((category) => category.id === 'chat')
    }
    return settingsCategories.find((category) => pathname === category.path || pathname.startsWith(`${category.path}/`))
}

export function getSettingsCategoryTitleKey(category: SettingsCategory, isAdmin: boolean): string {
    if (category.id === 'connections' && !isAdmin) {
        return 'settings.connections.memberTitle'
    }
    return category.titleKey
}
