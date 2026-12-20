import { useMemo, useState } from 'react'
import { verifyFeatureMap, verifyJourneys } from 'virtual:verify-feature-map'
import {
    SettingsPageContent,
    SettingsSection,
    settingsFieldClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'

export default function ConsoleVerifyMapPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const { activeUser, isLoading } = useActiveWorkspaceUser(api)
    const [query, setQuery] = useState('')
    const [openFile, setOpenFile] = useState<string | null>(verifyFeatureMap[0]?.file ?? null)

    const isPilot = activeUser?.pilot === true
    const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase()
        if (!needle) return verifyFeatureMap
        return verifyFeatureMap.filter((entry) => (
            entry.title.toLowerCase().includes(needle)
            || entry.id.toLowerCase().includes(needle)
            || entry.routes.some((route) => route.toLowerCase().includes(needle))
            || entry.subFeatures.some((item) => item.toLowerCase().includes(needle))
            || entry.pitfalls.some((item) => item.toLowerCase().includes(needle))
        ))
    }, [query])

    if (!isLoading && !isPilot) {
        return (
            <SettingsPageContent>
                <SettingsSection>
                    <div className={settingsRowClass}>
                        <div className="text-[15px] text-[var(--app-fg)]">{t('settings.trust.pilotOnly')}</div>
                        <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{t('console.map.pilotOnlyHint')}</div>
                    </div>
                </SettingsSection>
            </SettingsPageContent>
        )
    }

    return (
        <SettingsPageContent>
            <p className="text-[13px] leading-relaxed text-[var(--app-hint)]">
                {t('console.map.intro', { features: verifyFeatureMap.length, journeys: verifyJourneys.length })}
            </p>

            <div>
                <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t('console.map.searchPlaceholder')}
                    aria-label={t('console.map.searchPlaceholder')}
                    className={settingsFieldClass}
                />
            </div>

            <SettingsSection title={t('console.map.featuresHeading', { count: filtered.length })}>
                {filtered.length === 0 ? (
                    <div className={`text-[13px] text-[var(--app-hint)] ${settingsRowClass}`}>
                        {t('console.map.emptySearch')}
                    </div>
                ) : (
                    filtered.map((entry, index) => {
                        const open = openFile === entry.file
                        return (
                            <div
                                key={entry.file}
                                style={{ ['--i' as string]: index }}
                                className={settingsRowClass}
                            >
                                <button
                                    type="button"
                                    aria-expanded={open}
                                    onClick={() => setOpenFile(open ? null : entry.file)}
                                    className="flex w-full cursor-pointer items-baseline justify-between gap-3 text-left"
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="text-[15px] font-medium text-[var(--app-fg)]">{entry.title}</div>
                                        <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--app-hint)]">
                                            {entry.routes.join(' · ')}
                                        </div>
                                    </div>
                                    <span className="shrink-0 text-[12px] font-semibold text-[var(--app-hint)]">
                                        {open ? `${t('handoff.action.collapse')} ▴` : `${t('handoff.action.expand')} ▾`}
                                    </span>
                                </button>

                                {open ? (
                                    <div className="mt-3 space-y-3 border-l-2 border-[var(--app-fg)] bg-[var(--app-subtle-bg)] px-3.5 py-3 text-[13px] leading-relaxed">
                                        {entry.subFeatures.length > 0 ? (
                                            <div>
                                                <div className="pw-eyebrow text-[var(--app-fg)]">{t('console.map.section.subFeatures')}</div>
                                                <ul className="mt-1 space-y-1 text-[var(--app-fg)]">
                                                    {entry.subFeatures.map((item) => (
                                                        <li key={item} className="flex gap-2">
                                                            <span className="text-[var(--app-hint)]">·</span>
                                                            <span className="min-w-0 flex-1">{item}</span>
                                                        </li>
                                                    ))}
                                                </ul>
                                            </div>
                                        ) : null}

                                        {entry.pitfalls.length > 0 ? (
                                            <div>
                                                <div className="pw-eyebrow text-[var(--app-accent)]">{t('console.map.section.pitfalls')}</div>
                                                <ul className="mt-1 space-y-1 text-[var(--app-fg)]">
                                                    {entry.pitfalls.map((item) => (
                                                        <li key={item} className="flex gap-2">
                                                            <span className="font-semibold text-[var(--app-accent)]">!</span>
                                                            <span className="min-w-0 flex-1">{item}</span>
                                                        </li>
                                                    ))}
                                                </ul>
                                            </div>
                                        ) : null}

                                        {entry.howToReach.length > 0 ? (
                                            <div>
                                                <div className="pw-eyebrow text-[var(--app-hint)]">{t('console.map.section.howToReach')}</div>
                                                <ul className="mt-1 space-y-1 text-[var(--app-hint)]">
                                                    {entry.howToReach.map((item) => (
                                                        <li key={item} className="flex gap-2">
                                                            <span>·</span>
                                                            <span className="min-w-0 flex-1">{item}</span>
                                                        </li>
                                                    ))}
                                                </ul>
                                            </div>
                                        ) : null}

                                        <div className="font-mono text-[11px] text-[var(--app-hint)]">
                                            docs/verify/references/features/{entry.file}
                                        </div>
                                    </div>
                                ) : null}
                            </div>
                        )
                    })
                )}
            </SettingsSection>

            {verifyJourneys.length > 0 ? (
                <SettingsSection title={t('console.map.journeysHeading', { count: verifyJourneys.length })}>
                    {verifyJourneys.map((journey, index) => (
                        <div key={journey.id} style={{ ['--i' as string]: index }} className={settingsRowClass}>
                            <div className="text-[15px] text-[var(--app-fg)]">{journey.title}</div>
                            {journey.summary ? (
                                <div className="mt-0.5 text-[13px] text-[var(--app-hint)]">{journey.summary}</div>
                            ) : null}
                        </div>
                    ))}
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
