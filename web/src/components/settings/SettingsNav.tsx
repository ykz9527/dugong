import { useNavigate } from '@tanstack/react-router'
import { useTranslation } from '@/lib/use-translation'
import { useAppearance } from '@/hooks/useTheme'
import { useFontScale } from '@/hooks/useFontScale'
import { useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { useAppContext } from '@/lib/app-context'
import { settingsCategories, type SettingsCategory, type SettingsCategoryGroup } from '@/routes/settings/categories'
import { ArrowRightIcon } from './SettingsPrimitives'

const ADMIN_ONLY_CATEGORIES = new Set(['users', 'git-host', 'storage'])
const GROUP_ORDER: readonly SettingsCategoryGroup[] = ['preferences', 'system']

export function getNamespaceFromToken(token: string): string | null {
    try {
        const payload = token.split('.')[1]
        if (!payload) return null
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
        const decoded = JSON.parse(atob(base64)) as { ns?: unknown }
        return typeof decoded.ns === 'string' ? decoded.ns : null
    } catch {
        return null
    }
}

/** Resolve admin status cleanly even when a test mocks `useAppContext()` with only `{ token }` or `{ api }`. */
export function resolveIsAdmin(isAdmin: boolean | undefined, token: string | null | undefined): boolean {
    if (typeof isAdmin === 'boolean') return isAdmin
    const ns = token ? getNamespaceFromToken(token) : null
    return ns === null ? true : ns === 'default'
}

/** Resolve namespace cleanly even when a test mocks `useAppContext()` with only `{ token }`. */
export function resolveNamespace(namespace: string | undefined, token: string | null | undefined): string {
    if (typeof namespace === 'string' && namespace.length > 0) return namespace
    return (token ? getNamespaceFromToken(token) : null) ?? 'default'
}

export function SettingsNav(props: { activeId?: string; mobile?: boolean }) {
    const navigate = useNavigate()
    const { isAdmin: ctxIsAdmin, token } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { t, locale } = useTranslation()
    const { appearance } = useAppearance()
    const { fontScale } = useFontScale()
    const { composerEnterBehavior } = useComposerEnterBehavior()

    const summaries: Record<string, string> = {
        general: locale === 'zh-CN' ? '简体中文' : 'English',
        display: `${t(`settings.display.appearance.${appearance}`)} · ${Math.round(fontScale * 100)}%`,
        chat: t(`settings.chat.enterBehavior.${composerEnterBehavior}`),
        voice: t('settings.hub.voice.summary'),
        weixin: t('settings.weixin.summary'),
        users: t('settings.users.summary'),
        'git-host': t('settings.gitHost.description'),
        storage: t('settings.storage.summary'),
        about: `v${__APP_VERSION__}`,
    }
    const visibleCategories = settingsCategories.filter((category) => {
        if (ADMIN_ONLY_CATEGORIES.has(category.id) && !isAdmin) {
            return false
        }
        return true
    })

    const grouped = GROUP_ORDER
        .map((group) => ({
            group,
            items: visibleCategories.filter((category): category is SettingsCategory => category.group === group)
        }))
        .filter((section) => section.items.length > 0)

    let rowIndex = 0

    return (
        <nav aria-label={t('settings.title')} className={props.mobile ? 'space-y-6' : 'flex flex-col gap-5 py-6 pl-4 pr-4 lg:pl-6'}>
            {grouped.map((section) => (
                <div key={section.group} className={props.mobile ? 'border-b border-[var(--app-border)]' : 'flex flex-col gap-0.5'}>
                    <div className={props.mobile ? 'pw-eyebrow pb-2 text-[var(--app-hint)]' : 'pw-eyebrow px-3 pb-1.5 text-[var(--app-hint)]'}>
                        {t(`settings.group.${section.group}`)}
                    </div>
                    {section.items.map((category) => {
                        const active = props.activeId === category.id
                        const index = rowIndex
                        rowIndex += 1
                        return (
                            <button
                                key={category.id}
                                type="button"
                                onClick={() => void navigate({ to: category.path })}
                                aria-current={active ? 'page' : undefined}
                                style={props.mobile ? { ['--i' as string]: index } : undefined}
                                className={props.mobile
                                    ? 'pw-ledger group flex min-h-14 w-full items-center gap-4 py-3 text-left'
                                    : `flex w-full items-center px-3 py-2 text-left text-[15px] transition-colors duration-300 ease-[var(--ease)] ${active ? 'bg-[var(--app-highlight-bg)] text-[var(--app-highlight-fg)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'}`}
                            >
                                <span className="min-w-0 flex-1">
                                    <span className={props.mobile ? 'text-[15px] text-[var(--app-fg)]' : ''}>
                                        {t(category.titleKey)}
                                    </span>
                                    {props.mobile ? <span className="mt-0.5 block truncate text-[13px] text-[var(--app-hint)]">{summaries[category.id]}</span> : null}
                                </span>
                                {props.mobile ? <ArrowRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)] transition-colors duration-300 group-hover:text-[var(--app-fg)]" /> : null}
                            </button>
                        )
                    })}
                </div>
            ))}

            <div className={props.mobile ? 'border-b border-[var(--app-border)]' : 'border-t border-[var(--app-border)] pt-4'}>
                <button
                    type="button"
                    onClick={() => void navigate({ to: '/console' })}
                    className={props.mobile
                        ? 'pw-ledger group flex min-h-14 w-full items-center gap-4 py-3 text-left'
                        : 'group flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[13px] font-semibold text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]'}
                >
                    <span className="min-w-0 flex-1">
                        <span className={props.mobile ? 'block text-[15px] font-medium text-[var(--app-fg)]' : ''}>
                            {t('console.openFromSettings')}
                        </span>
                        {props.mobile ? (
                            <span className="mt-0.5 block truncate text-[13px] text-[var(--app-hint)]">
                                {t('console.openFromSettingsHint')}
                            </span>
                        ) : null}
                    </span>
                    <ArrowRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)] transition-colors duration-300 group-hover:text-[var(--app-fg)]" />
                </button>
            </div>
        </nav>
    )
}
