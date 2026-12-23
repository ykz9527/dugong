import { Fragment, useCallback, useMemo, useState } from 'react'
import type { EChartsCoreOption } from 'echarts/core'
import type { WorkspaceUser } from '@hapi/protocol'
import { formatRelativeTime } from '@/lib/relativeTime'
import { formatTokens } from '@/lib/formatTokens'
import { useTranslation } from '@/lib/use-translation'
import {
    formatHours,
    groupRows,
    usageByUser,
    type InsightRow,
    type Range,
    type UserUsage as Usage
} from '@/routes/console/insights'
import { hatch, tipRow, tipTitle } from './chartTheme'
import { ChartPanel, labelWidth, matrixOption, nameAxis, shortDay } from './DispatchCharts'
import { EChart, tooltip, type ChartContext, type ChartItem } from './EChart'

type SortKey = 'workHours' | 'tokens' | 'turns' | 'sessions' | 'done' | 'waiting' | 'working' | 'minutesPerTurn' | 'waitHours'

const COLUMNS: ReadonlyArray<{ key: SortKey; wide: boolean }> = [
    { key: 'workHours', wide: false },
    { key: 'tokens', wide: false },
    { key: 'turns', wide: true },
    { key: 'sessions', wide: true },
    { key: 'done', wide: true },
    { key: 'waiting', wide: false },
    { key: 'working', wide: true },
    { key: 'minutesPerTurn', wide: true },
    { key: 'waitHours', wide: true }
]
const ROW_HEIGHT = 26
const TEXTURES = 3

/** Everyone's usage, for admins. Which hub user a session counts for follows from its directory. */
export default function UserUsage(props: {
    rows: InsightRow[]
    users: WorkspaceUser[]
    days: string[]
    range: Range
    onOpenTask: (taskId: string, sessionId: string | null) => void
}) {
    const { t } = useTranslation()
    const { rows, users, days, range } = props
    const [sort, setSort] = useState<SortKey>('workHours')
    const [expanded, setExpanded] = useState<string | null>(null)
    const people = useMemo(
        () => usageByUser(rows, users, range, t('console.users.unowned'))
            .sort((a, b) => (b[sort] ?? 0) - (a[sort] ?? 0) || (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)),
        [rows, users, range, sort, t]
    )
    const total = (key: 'workHours' | 'tokens' | 'turns' | 'done') => people.reduce((sum, person) => sum + person[key], 0)
    const named = people.filter((person) => person.id !== null)
    const turns = total('turns')
    const facts = [
        { key: 'active', value: `${named.filter((person) => person.workHours > 0).length} / ${named.length}`, unit: t('console.users.unit.people') },
        { key: 'workHours', value: formatHours(total('workHours')), unit: t('console.users.unit.hours') },
        { key: 'tokens', value: formatTokens(total('tokens')), unit: '' },
        { key: 'turns', value: turns.toLocaleString('en-US'), unit: t('console.users.unit.turns') },
        { key: 'done', value: String(total('done')), unit: t('console.users.unit.cards') },
        { key: 'minutesPerTurn', value: turns > 0 ? formatHours(total('workHours') * 60 / turns) : '—', unit: t('console.users.unit.minutes') }
    ]

    return (
        <section className="pw-section" data-testid="dispatch-users-section">
            <div className="flex flex-wrap items-baseline gap-2.5 border-b border-[var(--app-rule)] pb-2.5">
                <h3 className="text-[15px] font-semibold text-[var(--app-fg)]">{t('console.users.title')}</h3>
                <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.users.range', { count: range })}</span>
                <span className="ml-auto rounded-full bg-[var(--app-subtle-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-hint)]">{t('console.users.adminOnly')}</span>
            </div>
            <dl className="grid grid-cols-3 gap-x-4 gap-y-3 py-4 lg:grid-cols-6">
                {facts.map((fact) => (
                    <div key={fact.key} className="min-w-0">
                        <dt className="text-[12px] text-[var(--app-hint)]">{t(`console.users.fact.${fact.key}`)}</dt>
                        <dd className="pw-title mt-1 whitespace-nowrap tabular-nums text-[var(--app-fg)]">
                            {fact.value}{fact.unit ? <small className="ml-1 text-[12px] tracking-normal text-[var(--app-hint)]">{fact.unit}</small> : null}
                        </dd>
                    </div>
                ))}
            </dl>
            <UserCharts people={people} days={days} range={range} />
            <div className="mt-5 overflow-x-auto">
                <table className="w-full border-collapse whitespace-nowrap text-[13.5px] tabular-nums text-[var(--app-fg)]">
                    <thead>
                        <tr className="border-b border-[var(--app-rule)] text-[12px] text-[var(--app-hint)]">
                            <th className="py-2 pr-3 text-left font-semibold">{t('console.users.column.user')}</th>
                            <th className="hidden px-2 py-2 text-left font-semibold lg:table-cell">{t('console.users.column.trend')}</th>
                            {COLUMNS.map((column) => (
                                <th
                                    key={column.key}
                                    aria-sort={sort === column.key ? 'descending' : 'none'}
                                    className={`px-2 py-2 text-right font-semibold ${column.wide ? 'hidden lg:table-cell' : ''}`}
                                >
                                    <button type="button" onClick={() => setSort(column.key)} className={`cursor-pointer hover:text-[var(--app-fg)] ${sort === column.key ? 'text-[var(--app-fg)]' : ''}`}>
                                        {t(`console.users.column.${column.key}`)}{sort === column.key ? ' ↓' : ''}
                                    </button>
                                </th>
                            ))}
                            <th className="px-2 py-2 text-left font-semibold">{t('console.users.column.lastActive')}</th>
                            <th aria-hidden="true" className="w-5" />
                        </tr>
                    </thead>
                    <tbody>
                        {people.map((person) => {
                            const key = person.id ?? 'unowned'
                            const isOpen = expanded === key
                            return (
                                <Fragment key={key}>
                                    <tr className="cursor-pointer border-b border-[var(--app-border)] hover:bg-[var(--app-subtle-bg)]" onClick={() => setExpanded(isOpen ? null : key)}>
                                        <td className="py-2.5 pr-3">
                                            <button type="button" aria-expanded={isOpen} className={`cursor-pointer font-medium ${person.id === null ? 'text-[var(--app-hint)]' : ''}`}>{person.name}</button>
                                        </td>
                                        <td className="hidden px-2 lg:table-cell"><Sparkline values={person.workByDay} max={Math.max(0.1, ...people.flatMap((other) => other.workByDay))} /></td>
                                        {COLUMNS.map((column) => (
                                            <td key={column.key} className={`px-2 text-right ${column.wide ? 'hidden lg:table-cell' : ''} ${column.key === 'waiting' && person.waiting > 0 ? 'font-semibold text-[var(--app-accent)]' : ''}`}>
                                                {cellText(person, column.key, t)}
                                            </td>
                                        ))}
                                        <td className="px-2">{person.lastActiveAt ? formatRelativeTime(person.lastActiveAt, t) : '—'}</td>
                                        <td aria-hidden="true" className="text-right">{isOpen ? '−' : '+'}</td>
                                    </tr>
                                    {isOpen ? (
                                        <tr className="border-b border-[var(--app-border)]">
                                            <td colSpan={COLUMNS.length + 4} className="whitespace-normal bg-[var(--app-subtle-bg)] p-4">
                                                <UserDetail person={person} range={range} onOpenTask={props.onOpenTask} />
                                            </td>
                                        </tr>
                                    ) : null}
                                </Fragment>
                            )
                        })}
                    </tbody>
                </table>
            </div>
        </section>
    )
}

type Translate = (key: string, params?: Record<string, string | number>) => string

function cellText(person: Usage, key: SortKey, t: Translate): string {
    const value = person[key]
    if (!value) return '—'
    if (key === 'tokens') return formatTokens(value)
    if (key === 'workHours' || key === 'waitHours') return t('console.charts.hours', { count: formatHours(value) })
    if (key === 'minutesPerTurn') return t('console.users.minutes', { count: formatHours(value) })
    return value.toLocaleString('en-US')
}

function Sparkline(props: { values: number[]; max: number }) {
    const width = 92
    const height = 22
    const x = (index: number) => index / (props.values.length - 1) * (width - 6) + 2
    const y = (value: number) => height - 3 - value / props.max * (height - 7)
    const last = props.values.length - 1
    return (
        <svg width={width} height={height} aria-hidden="true" className="block">
            <polyline points={props.values.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(' ')} fill="none" stroke="var(--app-fg)" strokeWidth="1.4" strokeLinejoin="round" />
            <circle cx={x(last)} cy={y(props.values[last])} r="2.2" fill="var(--app-fg)" />
        </svg>
    )
}

function UserDetail(props: { person: Usage; range: Range; onOpenTask: (taskId: string, sessionId: string | null) => void }) {
    const { t } = useTranslation()
    const { person, range } = props
    const rest = t('console.charts.rest')
    const open = person.rows
        .filter((row) => row.taskId && (row.status === 'waiting' || row.status === 'stopped' || row.status === 'working'))
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
        .filter((row, index, all) => all.findIndex((other) => other.taskId === row.taskId) === index)
    return (
        <div className="grid grid-cols-1 gap-5 text-[13px] lg:grid-cols-3">
            <Breakdown title={t('console.users.detail.projects')} items={groupRows(person.rows, 'project', 'work', range, 6, rest).map((group) => ({ name: group.name, value: group.value, text: formatHours(group.value) }))} />
            <Breakdown title={t('console.users.detail.models')} items={groupRows(person.rows, 'model', 'tokens', range, 6, rest).map((group) => ({ name: group.name, value: group.value, text: formatTokens(group.value) }))} />
            <div className="min-w-0">
                <h4 className="pw-eyebrow mb-2 text-[var(--app-hint)]">{t('console.users.detail.open')}</h4>
                {open.length === 0 ? <p className="text-[var(--app-hint)]">{t('console.users.detail.none')}</p> : (
                    <ul className="max-h-56 overflow-y-auto">
                        {open.map((row) => (
                            <li key={row.id}>
                                <button type="button" onClick={() => props.onOpenTask(row.taskId!, row.sessionId)} className="flex w-full cursor-pointer items-baseline gap-2 py-1 text-left hover:underline">
                                    <i aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${row.status === 'working' ? 'bg-[var(--app-fg)]' : 'bg-[var(--app-accent)]'}`} />
                                    <span className="min-w-0 flex-1 truncate">{row.title}</span>
                                    <span className="shrink-0 text-[12px] text-[var(--app-hint)]">{t(`console.charts.status.${row.status}`)}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </div>
    )
}

function Breakdown(props: { title: string; items: Array<{ name: string; value: number; text: string }> }) {
    const { t } = useTranslation()
    const items = props.items.filter((item) => item.value > 0)
    const max = Math.max(1e-6, ...items.map((item) => item.value))
    return (
        <div className="min-w-0">
            <h4 className="pw-eyebrow mb-2 text-[var(--app-hint)]">{props.title}</h4>
            {items.length === 0 ? <p className="text-[var(--app-hint)]">{t('console.charts.empty')}</p> : items.map((item) => (
                <div key={item.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_44px] items-center gap-2 py-1">
                    <span className="truncate" title={item.name}>{item.name}</span>
                    <span className="h-1.5 bg-[var(--app-bg)]"><i className="block h-full bg-[var(--app-fg)]" style={{ width: `${item.value / max * 100}%` }} /></span>
                    <span className="text-right tabular-nums">{item.text}</span>
                </div>
            ))}
        </div>
    )
}

function UserCharts(props: { people: Usage[]; days: string[]; range: Range }) {
    const { t } = useTranslation()
    const { people, days, range } = props
    // Bottom-up, as ECharts counts category rows.
    const rows = useMemo(() => [...people].reverse(), [people])
    const names = useMemo(() => rows.map((person) => person.name), [rows])
    const labels = useMemo(() => {
        const list = days.slice(-range).map(shortDay)
        list[list.length - 1] = t('console.charts.today')
        return list
    }, [days, range, t])
    const height = people.length * ROW_HEIGHT + 28

    const activity = useCallback((context: ChartContext) => matrixOption({
        context, names, labels, values: rows.map((person) => person.workByDay), isDim: () => false, totals: false, clickable: false,
        hours: (value) => t('console.charts.hours', { count: formatHours(value) }), totalLabel: ''
    }), [names, labels, rows, t])

    const hours = useCallback(({ theme, width }: ChartContext): EChartsCoreOption => {
        const left = labelWidth(names, Math.round(width * 0.3))
        const rowHeight = (height - 36) / people.length
        return {
            grid: people.map((_, index) => ({ id: `g${index}`, left, right: 12, top: 12 + index * rowHeight - rowHeight * 0.35, height: rowHeight * 1.3 })),
            xAxis: people.map((_, index) => ({
                id: `x${index}`, gridIndex: index, type: 'category', boundaryGap: false, data: Array.from({ length: 25 }, (_, hour) => hour),
                axisLine: { show: true, lineStyle: { color: theme.line } }, axisTick: { show: false },
                axisLabel: {
                    show: index === people.length - 1, color: theme.hint, fontSize: 11, interval: 5, margin: 10,
                    formatter: (hour: string) => Number(hour) > 0 ? t('console.users.hour', { hour }) : ''
                }
            })),
            yAxis: people.map((person, index) => ({
                id: `y${index}`, gridIndex: index, type: 'value', min: 0, max: Math.max(1, ...person.hours) * 1.15,
                axisLabel: { show: false }, splitLine: { show: false }, axisLine: { show: false },
                name: person.name, nameLocation: 'start', nameGap: -9,
                nameTextStyle: { color: theme.fg, fontSize: 12.5, align: 'left', width: left - 8, overflow: 'truncate', padding: [0, 0, 0, -left] }
            })),
            tooltip: tooltip(theme, {
                trigger: 'axis', axisPointer: { lineStyle: { color: theme.quiet, type: 'solid' } },
                formatter: (items: ChartItem[]) => {
                    const hour = items[0].dataIndex % 24
                    return tipRow(`${people[items[0].seriesIndex ?? 0].name} ${t('console.users.hour', { hour })}`, t('console.users.turns', { count: Number(items[0].value) }))
                }
            }),
            series: people.map((person, index) => ({
                id: `s${index}`, type: 'line', xAxisIndex: index, yAxisIndex: index, data: [...person.hours, person.hours[0]],
                smooth: 0.45, smoothMonotone: 'x', symbol: 'none', z: index + 2,
                lineStyle: { color: person.turns > 0 ? theme.fg : theme.line, width: 1.5 },
                // Each row covers the one behind it, so tall peaks can overlap.
                areaStyle: { color: theme.bg, opacity: 1 }
            }))
        }
    }, [people, names, height, t])

    const agents = useMemo(() => {
        const totals = new Map<string, number>()
        for (const person of people) for (const [agent, tokens] of Object.entries(person.tokensByAgent)) totals.set(agent, (totals.get(agent) ?? 0) + tokens)
        return [...totals].filter(([, tokens]) => tokens > 0).sort((a, b) => b[1] - a[1]).map(([agent]) => agent)
    }, [people])
    const textured = useMemo(() => agents.slice(0, TEXTURES), [agents])
    const hasRest = agents.length > TEXTURES

    const tokens = useCallback(({ theme, width }: ChartContext): EChartsCoreOption => {
        const left = labelWidth(names, Math.round(width * 0.3))
        const fills = [
            { color: theme.fg },
            { color: hatch(theme.fg), borderColor: theme.fg, borderWidth: 1 },
            { color: theme.bg, borderColor: theme.fg, borderWidth: 1 },
            { color: theme.quiet }
        ]
        const series = [
            ...textured.map((agent) => ({ name: agent, values: rows.map((person) => person.tokensByAgent[agent] ?? 0) })),
            ...(hasRest ? [{
                name: t('console.charts.rest'),
                values: rows.map((person) => Object.entries(person.tokensByAgent).reduce((sum, [agent, value]) => textured.includes(agent) ? sum : sum + value, 0))
            }] : [])
        ]
        return {
            grid: { id: 'main', left, right: 50, top: 0, bottom: 0 },
            xAxis: { id: 'tokens', type: 'value', show: false, max: Math.max(1, ...rows.map((person) => person.tokens)) },
            yAxis: [nameAxis(theme, names, left), {
                id: 'values', type: 'category', data: rows.map((_, index) => `${index}`), axisLine: { show: false }, axisTick: { show: false },
                axisLabel: { color: theme.hint, fontSize: 12, interval: 0, formatter: (index: string) => rows[Number(index)].tokens > 0 ? formatTokens(rows[Number(index)].tokens) : '—' }
            }],
            tooltip: tooltip(theme, {
                trigger: 'axis', axisPointer: { type: 'none' },
                formatter: (items: ChartItem[]) => tipTitle(items[0].name)
                    + items.filter((item) => Number(item.value) > 0).map((item) => tipRow(item.seriesName ?? '', formatTokens(Number(item.value)))).join('')
            }),
            // Zero-width segments would still draw their frame.
            series: series.map((entry, index) => ({ id: `agent${index}`, name: entry.name, type: 'bar', stack: 'tokens', barWidth: 11, data: entry.values.map((value) => value > 0 ? value : null), itemStyle: fills[index] }))
        }
    }, [rows, names, textured, hasRest, t])

    const swatches = ['var(--app-fg)', 'repeating-linear-gradient(135deg, var(--app-fg) 0 1px, transparent 1px 3px)', 'none', 'var(--p-grey-3)']
    return (
        <div className="grid grid-cols-1 divide-y divide-[var(--app-border)] border border-t-[var(--app-rule)] border-[var(--app-border)] lg:grid-cols-[1.1fr_1.1fr_1fr] lg:divide-x lg:divide-y-0">
            <ChartPanel title={t('console.users.chart.days')} aside={<span>{t('console.charts.matrix.legend')}</span>}>
                <EChart label={t('console.users.chart.days')} height={height} option={activity} />
            </ChartPanel>
            <ChartPanel title={t('console.users.chart.hours')} aside={<span>{t('console.users.chart.hoursLegend')}</span>}>
                <EChart label={t('console.users.chart.hours')} height={height} option={hours} />
            </ChartPanel>
            <ChartPanel title={t('console.users.chart.tokens')}>
                <EChart label={t('console.users.chart.tokens')} height={people.length * ROW_HEIGHT + 4} option={tokens} />
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-[var(--app-fg)]">
                    {[...textured, ...(hasRest ? [t('console.charts.rest')] : [])].map((agent, index) => (
                        <span key={agent} className="flex items-center gap-1.5">
                            <i aria-hidden="true" className={`inline-block h-2 w-2 ${index < TEXTURES ? 'border border-[var(--app-fg)]' : ''}`} style={{ background: swatches[index] }} />
                            {agent}
                        </span>
                    ))}
                </div>
            </ChartPanel>
        </div>
    )
}
