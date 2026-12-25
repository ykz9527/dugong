export type SettingsCategoryGroup = 'preferences' | 'system'

export const settingsCategories = [
    { id: 'display', path: '/settings/display', titleKey: 'settings.display.title', group: 'preferences' },
    { id: 'general', path: '/settings/general', titleKey: 'settings.general.title', group: 'preferences' },
    { id: 'chat', path: '/settings/chat', titleKey: 'settings.chat.title', group: 'preferences' },
    { id: 'voice', path: '/settings/voice', titleKey: 'settings.voice.title', group: 'preferences' },
    { id: 'weixin', path: '/settings/weixin', titleKey: 'settings.weixin.title', group: 'system' },
    { id: 'users', path: '/settings/users', titleKey: 'settings.users.title', group: 'system' },
    { id: 'git-host', path: '/settings/git-host', titleKey: 'settings.gitHost.title', group: 'system' },
    { id: 'storage', path: '/settings/storage', titleKey: 'settings.storage.title', group: 'system' },
    { id: 'about', path: '/settings/about', titleKey: 'settings.about.title', group: 'system' },
] as const

export type SettingsCategory = typeof settingsCategories[number]

export function getSettingsCategory(pathname: string): SettingsCategory | undefined {
    return settingsCategories.find((category) => pathname === category.path || pathname.startsWith(`${category.path}/`))
}
