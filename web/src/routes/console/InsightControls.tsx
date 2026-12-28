import { settingsPillClass } from '@/components/settings/SettingsPrimitives'
import { useTranslation } from '@/lib/use-translation'
import type { InsightFilters, Range } from './insights'

export function InsightsToolbar(props: {
    range: Range
    hidden: boolean
    summary?: string | null
    onRange: (range: Range) => void
    onToggle: () => void
}) {
    const { t } = useTranslation()
    return (
        <div
            className={`flex flex-wrap items-center gap-2 border-b pb-2.5 ${
                props.hidden ? 'border-[var(--app-border)]' : 'border-[var(--app-rule)]'
            }`}
        >
            <div className="mr-auto flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">{t('console.charts.title')}</h3>
                {props.hidden && props.summary ? (
                    <span className="text-[12.5px] tabular-nums text-[var(--app-hint)]">{props.summary}</span>
                ) : null}
            </div>
            {props.hidden ? null : ([7, 14] as const).map((range) => (
                <button key={range} type="button" aria-pressed={props.range === range} onClick={() => props.onRange(range)} className={settingsPillClass(props.range === range)}>
                    {t('console.charts.days', { count: range })}
                </button>
            ))}
            <button type="button" aria-expanded={!props.hidden} onClick={props.onToggle} className={settingsPillClass(false)}>
                {t(props.hidden ? 'console.charts.show' : 'console.charts.hide')}
            </button>
        </div>
    )
}

/** What the charts filtered the list by; each chip lifts its own filter. */
export function FilterChips(props: { filters: InsightFilters; days: string[]; onClear: (patch: InsightFilters) => void }) {
    const { t } = useTranslation()
    const entries = (Object.entries(props.filters) as Array<[keyof InsightFilters, string | number]>).filter(([, value]) => value !== undefined)
    if (entries.length === 0) return null
    const text = (key: keyof InsightFilters, value: string | number) => {
        if (key === 'day') return t('console.charts.filter.day', { day: props.days[Number(value)]?.slice(5) ?? '' })
        return key === 'status' ? t(`console.charts.status.${value}`) : String(value)
    }
    return (
        <div className="mt-3 flex flex-wrap gap-1.5">
            {entries.map(([key, value]) => (
                <button
                    key={key}
                    type="button"
                    aria-label={t('console.charts.filter.clear', { name: text(key, value) })}
                    onClick={() => props.onClear({ [key]: value })}
                    className="cursor-pointer rounded-full border border-[var(--app-fg)] px-3 py-1 text-[12.5px] font-semibold text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                >
                    {text(key, value)} ×
                </button>
            ))}
        </div>
    )
}
