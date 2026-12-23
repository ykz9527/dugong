import { useCallback, useMemo, type ReactNode } from 'react'
import type { EChartsCoreOption } from 'echarts/core'
import { SelectControl } from '@/components/ui/select-control'
import { formatTokens } from '@/lib/formatTokens'
import { useTranslation } from '@/lib/use-translation'
import {
    backlogByDay,
    countByStatus,
    filterRows,
    formatHours,
    formatMetric,
    groupRows,
    METRICS,
    openTaskPoints,
    sumRange,
    workHoursByDay,
    type Dimension,
    type InsightFilters,
    type InsightRow,
    type Metric,
    type Range,
    type TaskPoint,
    type WorkStatus
} from '@/routes/console/insights'
import { hatch, tipRow, tipTitle, type ChartTheme } from './chartTheme'
import { EChart, tooltip, type ChartContext, type ChartItem } from './EChart'

/**
 * The dispatch page's charts. Black, grey and texture carry the data; red is
 * only what waits for a person (DESIGN.md §1.1). Clicking a mark filters the
 * task list; a dot that is one card opens it.
 */

export type ChartsState = {
    rows: InsightRow[]
    /** `YYYY-MM-DD`, 28 of them. */
    days: string[]
    range: Range
    filters: InsightFilters
    dimension: Dimension
    dimensions: readonly Dimension[]
    metric: Metric
    isNarrow: boolean
    onFilter: (patch: InsightFilters) => void
    onDimension: (dimension: Dimension) => void
    onMetric: (metric: Metric) => void
    onOpenTask: (taskId: string, sessionId: string | null) => void
}

const STATUS_FILL: Partial<Record<WorkStatus, string>> = {
    waiting: 'var(--app-accent)',
    working: 'var(--app-fg)',
    stopped: 'repeating-linear-gradient(135deg, var(--app-accent) 0 1.5px, transparent 1.5px 4px)',
    done: 'var(--app-border)'
}
const STATUS_BAR: readonly WorkStatus[] = ['waiting', 'working', 'stopped', 'done']
const MAX_GROUPS = 7

export function ChartPanel(props: { title: string; aside?: ReactNode; className?: string; children: ReactNode }) {
    return (
        <div className={`min-w-0 px-4 py-3.5 ${props.className ?? ''}`}>
            <div className="mb-1.5 flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
                <h4 className="text-[13px] font-semibold text-[var(--app-fg)]">{props.title}</h4>
                {props.aside ? <div className="ml-auto flex items-center gap-3 text-[12px] text-[var(--app-hint)]">{props.aside}</div> : null}
            </div>
            {props.children}
        </div>
    )
}

export function shortDay(day: string): string {
    return day.slice(5)
}

function useDayLabels(days: string[], range: Range): string[] {
    const { t } = useTranslation()
    return useMemo(() => {
        const labels = days.slice(-range).map(shortDay)
        labels[labels.length - 1] = t('console.charts.today')
        return labels
    }, [days, range, t])
}

/** Room for the longest name, in the 12.5px label face; CJK glyphs are twice as wide. */
export function labelWidth(names: readonly string[], max: number): number {
    const widest = Math.max(0, ...names.map((name) => [...name].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e80 ? 13 : 7), 0)))
    return Math.min(max, Math.max(36, widest + 6))
}

export function nameAxis(theme: ChartTheme, names: readonly string[], width: number, isDim: (name: string) => boolean = () => false) {
    return {
        id: 'names', type: 'category', data: names, axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
        axisLabel: {
            color: (name: string) => isDim(name) ? theme.quiet : theme.fg,
            fontSize: 12.5, align: 'left', margin: width, width: width - 6, overflow: 'truncate', interval: 0
        }
    }
}

export function OverviewCharts(props: ChartsState) {
    const { isNarrow } = props
    return (
        <div className="grid grid-cols-1 divide-y divide-[var(--app-border)] border border-t-0 border-[var(--app-border)] lg:grid-cols-[0.8fr_1.35fr_1.15fr] lg:divide-x lg:divide-y-0">
            <BacklogPanel {...props} />
            <WorkPanel {...props} />
            {isNarrow ? null : <DistributionPanel {...props} />}
        </div>
    )
}

export function DetailCharts(props: ChartsState) {
    const { isNarrow } = props
    return (
        <div className="divide-y divide-[var(--app-border)] border border-t-0 border-[var(--app-border)]">
            {isNarrow ? <DistributionPanel {...props} /> : null}
            <div className="grid grid-cols-1 divide-y divide-[var(--app-border)] lg:grid-cols-[1.2fr_1fr] lg:divide-x lg:divide-y-0">
                <MatrixPanel {...props} />
                <EffortPanel {...props} />
            </div>
            <FlowPanel {...props} />
        </div>
    )
}

function BacklogPanel(props: ChartsState) {
    const { t } = useTranslation()
    const { rows, filters, range, onFilter } = props
    const labels = useDayLabels(props.days, range)
    const scoped = useMemo(() => filterRows(rows, filters, 'status'), [rows, filters])
    const counts = useMemo(() => countByStatus(scoped, range), [scoped, range])
    const backlog = useMemo(() => backlogByDay(scoped, range), [scoped, range])
    const now = backlog[backlog.length - 1]
    const change = now - backlog[backlog.length - 2]
    const statuses = STATUS_BAR.map((status) => ({ status, count: counts[status], label: t(`console.charts.status.${status}`) }))

    const option = useCallback(({ theme }: ChartContext): EChartsCoreOption => ({
        grid: { id: 'main', left: 2, right: 6, top: 6, bottom: 3 },
        xAxis: { id: 'days', type: 'category', show: false, boundaryGap: false, data: labels },
        yAxis: { id: 'count', show: false, min: 0 },
        tooltip: tooltip(theme, {
            trigger: 'axis', axisPointer: { lineStyle: { color: theme.quiet, type: 'solid' } },
            formatter: (items: ChartItem[]) => tipRow(items[0].name, t('console.charts.cards', { count: Number(items[0].value) }))
        }),
        series: [{
            id: 'backlog', type: 'line', data: backlog, step: 'middle', symbol: 'none',
            lineStyle: { color: theme.accent, width: 1.5 },
            areaStyle: { color: hatch(theme.accent), opacity: 0.5 },
            markPoint: {
                symbol: 'circle', symbolSize: 7, itemStyle: { color: theme.accent }, label: { show: false }, silent: true,
                data: [{ coord: [backlog.length - 1, now] }]
            }
        }]
    }), [backlog, labels, now, t])

    return (
        <ChartPanel title={t('console.charts.backlog.title')}>
            <div className="flex items-end gap-3">
                <b className={`text-[58px] font-medium leading-[0.95] tracking-[-0.06em] tabular-nums ${now > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}`}>{now}</b>
                <div className="pb-1 text-[12.5px] leading-snug text-[var(--app-hint)]">
                    <div>{t('console.charts.backlog.change')} <span className="font-semibold tabular-nums text-[var(--app-fg)]">{change > 0 ? `+${change}` : change}</span></div>
                    <div className="tabular-nums">{t('console.charts.backlog.peak', { count: Math.max(...backlog) })}</div>
                </div>
            </div>
            <div className="mt-2">
                <EChart label={t('console.charts.backlog.label', { values: backlog.join(', ') })} height={44} option={option} />
            </div>
            <div className="mt-2.5 flex h-2 gap-0.5" aria-hidden="true">
                {statuses.filter((entry) => entry.count > 0).map((entry) => (
                    <button
                        key={entry.status}
                        type="button"
                        tabIndex={-1}
                        onClick={() => onFilter({ status: entry.status })}
                        className="h-full min-w-1 cursor-pointer"
                        style={{ flex: entry.count, background: STATUS_FILL[entry.status], opacity: filters.status && filters.status !== entry.status ? 0.25 : 1 }}
                    />
                ))}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                {statuses.map((entry) => (
                    <button
                        key={entry.status}
                        type="button"
                        aria-pressed={filters.status === entry.status}
                        onClick={() => onFilter({ status: entry.status })}
                        className="flex cursor-pointer items-center gap-1.5 text-[12px] tabular-nums text-[var(--app-fg)] underline-offset-4 hover:underline aria-pressed:font-semibold"
                    >
                        <i aria-hidden="true" className="inline-block h-2 w-2" style={{ background: STATUS_FILL[entry.status] }} />
                        {entry.label} {entry.count}
                    </button>
                ))}
            </div>
        </ChartPanel>
    )
}

function WorkPanel(props: ChartsState) {
    const { t } = useTranslation()
    const { rows, filters, range, dimension, isNarrow, onFilter } = props
    const labels = useDayLabels(props.days, range)
    const scoped = useMemo(() => filterRows(rows, filters, 'day'), [rows, filters])
    const firstDay = props.days.length - range
    const selected = filters.day === undefined ? null : filters.day - firstDay

    const option = useCallback(({ theme }: ChartContext): EChartsCoreOption => {
        const current = workHoursByDay(scoped, range)
        const previous = workHoursByDay(scoped, range, 1)
        const average = current.reduce((sum, value) => sum + value, 0) / range
        const peak = Math.max(...current)
        const hours = (value: number) => t('console.charts.hours', { count: formatHours(value) })
        return {
            grid: { id: 'main', left: 30, right: 44, top: 22, bottom: 22 },
            xAxis: {
                id: 'days', type: 'category', boundaryGap: false, data: labels,
                axisLine: { lineStyle: { color: theme.fg } }, axisTick: { show: true, length: 4, lineStyle: { color: theme.fg } },
                axisLabel: { color: theme.hint, fontSize: 11, interval: range === 7 ? 0 : isNarrow ? 5 : 2 }
            },
            yAxis: {
                id: 'hours', type: 'value', splitNumber: 3, minInterval: 1,
                axisLabel: { color: theme.hint, fontSize: 11 }, splitLine: { lineStyle: { color: theme.line } }
            },
            tooltip: tooltip(theme, {
                trigger: 'axis', axisPointer: { type: 'line', lineStyle: { color: theme.fg, width: 1, type: 'solid' } },
                formatter: (items: ChartItem[]) => {
                    const day = items[0].dataIndex
                    const spent = new Map<string, number>()
                    for (const row of scoped) spent.set(row[dimension], (spent.get(row[dimension]) ?? 0) + row.work[firstDay + day] / 60)
                    const largest = [...spent].filter(([, value]) => value >= 0.05).sort((a, b) => b[1] - a[1]).slice(0, 4)
                    return tipTitle(labels[day])
                        + tipRow(t('console.charts.current'), hours(current[day]))
                        + tipRow(t('console.charts.previous'), hours(previous[day]))
                        + (largest.length > 0 ? `<div style="height:1px;background:${theme.quiet};margin:6px 0"></div>` : '')
                        + largest.map(([name, value]) => tipRow(name, formatHours(value))).join('')
                }
            }),
            series: [{
                id: 'previous', type: 'line', data: previous, symbol: 'none', smooth: 0.25, smoothMonotone: 'x', z: 1, cursor: 'pointer',
                lineStyle: { color: theme.quiet, width: 1.3, type: [4, 4] }
            }, {
                id: 'current', type: 'line', data: current, symbol: 'circle', symbolSize: 7, showSymbol: false, smooth: 0.25, smoothMonotone: 'x', z: 2, cursor: 'pointer',
                itemStyle: { color: theme.fg, borderColor: theme.bg, borderWidth: 2 },
                lineStyle: { color: theme.fg, width: 2.2 },
                areaStyle: { color: hatch(theme.fg, 5), opacity: 0.32 },
                markLine: {
                    silent: true, symbol: 'none', animation: false,
                    data: [
                        { yAxis: average, lineStyle: { color: theme.hint, width: 1, type: [1, 3] }, label: { formatter: t('console.charts.average', { count: formatHours(average) }), color: theme.hint, fontSize: 11, position: 'end' } },
                        ...(selected === null || selected < 0 ? [] : [{ xAxis: selected, lineStyle: { color: theme.fg, width: 2, type: 'solid' }, label: { show: false } }])
                    ]
                },
                markPoint: {
                    silent: true, symbol: 'circle', symbolSize: 7, itemStyle: { color: theme.fg },
                    label: { show: true, position: 'top', color: theme.fg, fontSize: 12, fontWeight: 600, formatter: formatHours(peak) },
                    data: peak > 0 ? [{ coord: [current.indexOf(peak), peak] }] : []
                }
            }]
        }
    }, [scoped, range, labels, dimension, firstDay, selected, isNarrow, t])

    return (
        <ChartPanel
            title={t('console.charts.work.title')}
            aside={(
                <>
                    <span><i aria-hidden="true" className="mr-1.5 inline-block w-4 border-t-2 border-[var(--app-fg)] align-middle" />{t('console.charts.current')}</span>
                    <span><i aria-hidden="true" className="mr-1.5 inline-block w-4 border-t-[1.5px] border-dashed border-[var(--p-grey-3)] align-middle" />{t('console.charts.previous')}</span>
                </>
            )}
        >
            <EChart
                label={t('console.charts.work.title')}
                height={isNarrow ? 150 : 172}
                option={option}
                onPlotClick={(x) => onFilter({ day: firstDay + Math.round(x) })}
            />
        </ChartPanel>
    )
}

function DistributionPanel(props: ChartsState) {
    const { t } = useTranslation()
    const { rows, filters, range, dimension, metric, onFilter } = props
    const groups = useMemo(
        () => groupRows(filterRows(rows, filters, dimension), dimension, metric, range, MAX_GROUPS, t('console.charts.rest')).reverse(),
        [rows, filters, dimension, metric, range, t]
    )
    const selected = filters[dimension]

    const option = useCallback(({ theme, width }: ChartContext): EChartsCoreOption => {
        const names = groups.map((group) => group.name)
        const max = Math.max(1e-6, ...groups.flatMap((group) => [group.value, group.previous]))
        const isDim = (name: string) => selected !== undefined && selected !== name
        const left = labelWidth(names, Math.round(width * 0.34))
        const change = (value: number, previous: number) => {
            if (previous <= 0) return t('console.charts.new')
            const pct = Math.round((value / previous - 1) * 100)
            return pct > 999 ? '>999%' : `${pct > 0 ? '+' : ''}${pct}%`
        }
        return {
            grid: { id: 'main', left: left + 2, right: 98, top: 4, bottom: 4 },
            xAxis: { id: 'value', type: 'value', show: false, min: -max * 0.02, max: max * 1.03 },
            yAxis: [nameAxis(theme, names, left, isDim), {
                id: 'values', type: 'category', axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
                // A category repeated is one category, so the index keeps equal values apart.
                data: groups.map((group, index) => `${index}`),
                axisLabel: {
                    margin: 10, interval: 0,
                    formatter: (index: string) => {
                        const group = groups[Number(index)]
                        return `{value|${formatMetric(group.value, metric)}}{change|${change(group.value, group.previous)}}`
                    },
                    rich: {
                        value: { color: theme.fg, fontSize: 12.5, fontWeight: 600, width: 40, align: 'right', fontFamily: theme.font },
                        change: { color: theme.hint, fontSize: 11.5, width: 46, align: 'right', fontFamily: theme.font }
                    }
                }
            }],
            tooltip: tooltip(theme, {
                trigger: 'item',
                formatter: (item: ChartItem) => {
                    const group = groups[(item.value as number[])[1]]
                    return tipTitle(group.name)
                        + tipRow(t('console.charts.current'), t(`console.charts.metricValue.${metric}`, { count: formatMetric(group.value, metric) }))
                        + tipRow(t('console.charts.previous'), t(`console.charts.metricValue.${metric}`, { count: formatMetric(group.previous, metric) }))
                }
            }),
            series: [{
                id: 'rails', type: 'custom', silent: true, data: groups.map((group, index) => [group.previous, index, group.value]),
                renderItem: (_: unknown, api: CustomApi) => {
                    const row = api.value(1)
                    const [startX, y] = api.coord([0, row])
                    const [endX] = api.coord([max, row])
                    const [fromX] = api.coord([api.value(0), row])
                    const [toX] = api.coord([api.value(2), row])
                    return {
                        type: 'group',
                        children: [
                            { type: 'line', shape: { x1: startX, y1: y, x2: endX, y2: y }, style: { stroke: theme.line, lineWidth: 1 } },
                            { type: 'line', shape: { x1: fromX, y1: y, x2: toX, y2: y }, style: { stroke: isDim(names[row]) ? theme.line : theme.fg, lineWidth: 2.5 } }
                        ]
                    }
                }
            }, {
                id: 'previous', type: 'scatter', symbolSize: 9, z: 3, cursor: 'pointer',
                data: groups.map((group, index) => ({ value: [group.previous, index], itemStyle: { color: theme.bg, borderColor: theme.quiet, borderWidth: 1.5, opacity: 1 } }))
            }, {
                id: 'current', type: 'scatter', symbolSize: 12, z: 4, cursor: 'pointer', emphasis: { scale: false },
                data: groups.map((group, index) => ({ value: [group.value, index], itemStyle: { color: isDim(group.name) ? theme.line : theme.fg, borderColor: theme.bg, borderWidth: 1.5, opacity: 1 } }))
            }]
        }
    }, [groups, selected, metric, t])

    return (
        <ChartPanel
            title={t('console.charts.distribution.title')}
            aside={(
                <>
                    <ChartSelect
                        label={t('console.charts.distribution.by')}
                        value={dimension}
                        options={props.dimensions.map((value) => ({ value, label: t(`console.charts.dimension.${value}`) }))}
                        onChange={props.onDimension}
                    />
                    <ChartSelect
                        label={t('console.charts.distribution.metric')}
                        value={metric}
                        options={METRICS.map((value) => ({ value, label: t(`console.charts.metric.${value}`) }))}
                        onChange={props.onMetric}
                    />
                </>
            )}
        >
            {groups.length === 0 ? <NoData height={172} /> : (
                <EChart
                    label={t('console.charts.distribution.label', { values: [...groups].reverse().map((group) => `${group.name} ${formatMetric(group.value, metric)}`).join(', ') })}
                    height={172}
                    option={option}
                    onPlotClick={(_, y) => {
                        const group = groups[Math.round(y)]
                        if (group && !group.rest) onFilter({ [dimension]: group.name })
                    }}
                />
            )}
        </ChartPanel>
    )
}

type CustomApi = { value: (dimension: number) => number; coord: (point: [number, number]) => [number, number] }

function NoData(props: { height: number }) {
    const { t } = useTranslation()
    return <p className="flex items-center text-[12.5px] text-[var(--app-hint)]" style={{ height: props.height }}>{t('console.charts.empty')}</p>
}

function ChartSelect<T extends string>(props: { label: string; value: T; options: Array<{ value: T; label: string }>; onChange: (value: T) => void }) {
    return (
        <SelectControl
            aria-label={props.label}
            value={props.value}
            onChange={(event) => props.onChange(event.target.value as T)}
            className="cursor-pointer border-0 border-b border-[var(--app-rule)] bg-transparent py-0.5 pl-0 pr-5 text-[12px] font-semibold text-[var(--app-fg)] outline-none focus-visible:outline-none focus:border-[var(--app-accent)]"
            chevronClassName="right-0 h-3.5 w-3.5"
        >
            {props.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </SelectControl>
    )
}

/** Rows × days, a circle per cell. With `totals`, bars on the top and right add them up. */
export function matrixOption(input: {
    context: ChartContext
    names: string[]
    labels: string[]
    /** `values[row][day]`, hours. */
    values: number[][]
    isDim: (name: string) => boolean
    totals: boolean
    clickable: boolean
    hours: (value: number) => string
    totalLabel: string
}): EChartsCoreOption {
    const { context: { theme, width, height }, names, labels, values, isDim, totals } = input
    const left = labelWidth(names, Math.round(width * 0.3))
    const right = totals ? 66 : 8
    const top = totals ? 52 : 4
    const cellWidth = (width - left - right) / labels.length
    const cell = Math.min(cellWidth, (height - top - 22) / names.length) * 0.92
    const max = Math.max(1e-6, ...values.flat())
    const byDay = labels.map((_, day) => values.reduce((sum, row) => sum + row[day], 0))
    const byRow = values.map((row) => row.reduce((sum, value) => sum + value, 0))
    const cursor = input.clickable ? 'pointer' : 'default'
    return {
        grid: [
            { id: 'main', left, right, top, bottom: 22 },
            ...(totals ? [{ id: 'top', left, right, top: 4, height: 40 }, { id: 'side', right: 4, width: 54, top, bottom: 22 }] : [])
        ],
        xAxis: [{
            id: 'days', type: 'category', data: labels, axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
            axisLabel: { color: theme.hint, fontSize: 11, interval: labels.length <= 7 ? 0 : width < 420 ? 5 : 3 }
        }, ...(totals ? [
            { id: 'topDays', gridIndex: 1, type: 'category', data: labels, show: false },
            { id: 'sideHours', gridIndex: 2, type: 'value', show: false, max: Math.max(1e-6, ...byRow) * 1.9 }
        ] : [])],
        yAxis: [nameAxis(theme, names, left, isDim), ...(totals ? [
            { id: 'topHours', gridIndex: 1, type: 'value', show: false },
            { id: 'sideNames', gridIndex: 2, type: 'category', data: names, show: false }
        ] : [])],
        tooltip: tooltip(theme, {
            trigger: 'item',
            formatter: (item: ChartItem) => {
                if (item.seriesId !== 'cells') return tipRow(`${item.name} ${input.totalLabel}`, input.hours(Number(item.value)))
                const [day, row] = item.value as number[]
                return tipRow(`${labels[day]} ${names[row]}`, input.hours(values[row][day]))
            }
        }),
        series: [{
            id: 'rails', type: 'custom', silent: true, data: names.map((_, row) => [0, row]),
            renderItem: (_: unknown, api: CustomApi) => {
                const [startX, y] = api.coord([0, api.value(1)])
                const [endX] = api.coord([labels.length - 1, api.value(1)])
                return { type: 'line', shape: { x1: startX - cellWidth / 2, y1: y, x2: endX + cellWidth / 2, y2: y }, style: { stroke: theme.line, lineWidth: 1 } }
            }
        }, {
            id: 'cells', type: 'scatter', cursor, emphasis: { scale: false, itemStyle: { color: theme.hint } },
            data: values.flatMap((row, rowIndex) => row.map((value, day) => ({
                value: [day, rowIndex],
                symbolSize: value >= 0.05 ? Math.max(3, Math.sqrt(value / max) * cell) : 0,
                itemStyle: { color: isDim(names[rowIndex]) ? theme.line : theme.fg, opacity: 1 }
            })))
        }, ...(totals ? [{
            id: 'byDay', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: byDay, barWidth: '46%',
            itemStyle: { color: theme.quiet }, emphasis: { itemStyle: { color: theme.fg } }
        }, {
            id: 'byRow', type: 'bar', xAxisIndex: 2, yAxisIndex: 2, data: byRow, barWidth: 5,
            itemStyle: { color: (item: ChartItem) => isDim(names[item.dataIndex]) ? theme.line : theme.fg },
            label: { show: true, position: 'right', formatter: (item: ChartItem) => formatHours(Number(item.value)), color: theme.hint, fontSize: 11.5 }
        }] : [])]
    }
}

function MatrixPanel(props: ChartsState) {
    const { t } = useTranslation()
    const { rows, filters, range, dimension, isNarrow, onFilter } = props
    const labels = useDayLabels(props.days, range)
    const groups = useMemo(
        () => groupRows(filterRows(rows, filters, dimension), dimension, 'work', range, MAX_GROUPS, t('console.charts.rest'))
            .filter((group) => group.value > 0).reverse(),
        [rows, filters, dimension, range, t]
    )
    const selected = filters[dimension]
    const option = useCallback((context: ChartContext) => matrixOption({
        context, labels,
        names: groups.map((group) => group.name),
        values: groups.map((group) => workHoursByDay(group.rows, range)),
        isDim: (name) => selected !== undefined && selected !== name,
        totals: true, clickable: true,
        hours: (value) => t('console.charts.hours', { count: formatHours(value) }),
        totalLabel: t('console.charts.total')
    }), [groups, labels, range, selected, t])
    const title = t('console.charts.matrix.title', { dimension: t(`console.charts.dimensionName.${dimension}`) })
    return (
        <ChartPanel title={title} aside={<span>{t('console.charts.matrix.legend')}</span>}>
            {groups.length === 0 ? <NoData height={262} /> : (
                <EChart
                    label={title}
                    height={isNarrow ? 236 : 268}
                    option={option}
                    onPlotClick={(_, y) => {
                        const group = groups[Math.round(y)]
                        if (group && !group.rest) onFilter({ [dimension]: group.name })
                    }}
                />
            )}
        </ChartPanel>
    )
}

const LOG_TICKS = [1, 3, 10, 30, 100, 300]

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)] ?? 1
}

function shortTitle(title: string): string {
    const chars = [...title]
    return chars.length > 14 ? `${chars.slice(0, 13).join('')}…` : title
}

function EffortPanel(props: ChartsState) {
    const { t } = useTranslation()
    const { rows, filters, range, isNarrow, onOpenTask } = props
    const points = useMemo(
        () => openTaskPoints(filterRows(rows, filters), range).sort((a, b) => b.tokens - a.tokens),
        [rows, filters, range]
    )

    const option = useCallback(({ theme }: ChartContext): EChartsCoreOption => {
        const minX = 0.4
        const minY = 0.4
        const maxX = Math.max(10, ...points.map((point) => point.workHours)) * 1.7
        const maxY = Math.max(10, ...points.map((point) => point.waitHours)) * 3
        const maxTokens = Math.max(1, ...points.map((point) => point.tokens))
        // Cards without recent work pile up on the left edge, where names would cover each other.
        const longest = points.filter((point) => point.status === 'waiting' && point.workHours > minX).sort((a, b) => b.waitHours - a.waitHours).slice(0, isNarrow ? 2 : 4)
        const busiest = [...points].sort((a, b) => b.workHours - a.workHours)[0]
        const named = new Set([busiest, ...longest].map((point) => point?.taskId))
        const axis = {
            type: 'log', splitLine: { show: false }, axisTick: { show: false },
            axisLabel: { color: theme.hint, fontSize: 11, customValues: LOG_TICKS }, nameTextStyle: { color: theme.hint, fontSize: 11 }
        }
        const fill = (point: TaskPoint) => point.status === 'waiting' ? theme.accent : point.status === 'working' ? theme.fg : theme.bg
        const corner = (name: string, x: number, y: number, position: 'left' | 'right') => ({ name, coord: [x, y], label: { position } })
        return {
            grid: { id: 'main', left: 36, right: 14, top: 22, bottom: 42 },
            xAxis: {
                ...axis, id: 'work', min: minX, max: maxX, name: t('console.charts.effort.work'), nameLocation: 'end', nameGap: -4,
                nameTextStyle: { ...axis.nameTextStyle, align: 'right', verticalAlign: 'top', padding: [26, 0, 0, 0] },
                axisLine: { onZero: false, lineStyle: { color: theme.fg } }
            },
            yAxis: {
                ...axis, id: 'wait', min: minY, max: maxY, name: t('console.charts.effort.wait'), nameGap: 8,
                nameTextStyle: { ...axis.nameTextStyle, align: 'left', padding: [0, 0, 0, -28] }, axisLine: { show: false }
            },
            tooltip: tooltip(theme, {
                trigger: 'item',
                formatter: (item: ChartItem) => {
                    const point = points[item.dataIndex]
                    return tipTitle(point.title, [point.project, point.agent, t(`console.charts.status.${point.status}`)].join(' · '))
                        + tipRow(t('console.charts.metric.work'), t('console.charts.hours', { count: formatHours(point.workHours) }))
                        + tipRow(t('console.charts.metric.wait'), t('console.charts.hours', { count: formatHours(point.waitHours) }))
                        + tipRow(t('console.charts.metric.tokens'), formatTokens(point.tokens))
                }
            }),
            series: [{
                id: 'cards', type: 'scatter', cursor: 'pointer',
                data: points.map((point) => ({
                    id: point.taskId, name: point.title,
                    value: [Math.max(minX * 1.15, point.workHours), Math.max(minY * 1.15, point.waitHours)],
                    symbolSize: 9 + Math.sqrt(point.tokens / maxTokens) * 20,
                    itemStyle: { color: fill(point), opacity: 1, borderColor: point.status === 'stopped' ? theme.accent : theme.bg, borderWidth: 1.5 },
                    label: {
                        show: named.has(point.taskId), formatter: shortTitle(point.title), color: theme.fg, fontSize: 12, distance: 6, textBorderColor: theme.bg, textBorderWidth: 3,
                        // Past the middle a name on the right would run out of the plot.
                        position: Math.log(point.workHours / minX) > Math.log(maxX / minX) * 0.55 ? 'left' : 'right'
                    }
                })),
                labelLayout: { hideOverlap: true },
                emphasis: { scale: false, itemStyle: { borderColor: theme.fg, borderWidth: 2 } },
                markLine: {
                    silent: true, symbol: 'none', animation: false, label: { show: false }, lineStyle: { color: theme.quiet, width: 1, type: [3, 3] },
                    data: [
                        { xAxis: Math.max(minX, median(points.map((point) => point.workHours))) },
                        { yAxis: Math.max(minY, median(points.map((point) => point.waitHours))) }
                    ]
                },
                markPoint: {
                    silent: true, symbol: 'rect', symbolSize: 0.1, itemStyle: { color: 'transparent' },
                    label: { show: true, color: theme.hint, fontSize: 11.5, formatter: (item: ChartItem) => item.name },
                    data: [
                        corner(t('console.charts.effort.onlyWaiting'), minX * 1.35, maxY * 0.8, 'right'),
                        corner(t('console.charts.effort.both'), maxX * 0.94, maxY * 0.8, 'left'),
                        corner(t('console.charts.effort.busy'), maxX * 0.94, minY * 1.25, 'left'),
                        corner(t('console.charts.effort.fresh'), minX * 1.35, minY * 1.25, 'right')
                    ]
                }
            }]
        }
    }, [points, isNarrow, t])

    return (
        <ChartPanel title={t('console.charts.effort.title')} aside={<span>{t('console.charts.effort.legend')}</span>}>
            {points.length === 0 ? <NoData height={262} /> : (
                <EChart
                    label={t('console.charts.effort.title')}
                    height={isNarrow ? 250 : 268}
                    option={option}
                    onItemClick={(item) => {
                        const point = points[item.dataIndex]
                        if (point) onOpenTask(point.taskId, point.sessionId)
                    }}
                />
            )}
        </ChartPanel>
    )
}

type FlowNode = { name: string; depth: number; value: number; label: string; needsPerson: boolean }

function FlowPanel(props: ChartsState) {
    const { t } = useTranslation()
    const { rows, filters, range, metric, isNarrow, onFilter } = props
    const hasMembers = props.dimensions.includes('member')
    const flow = useMemo(() => {
        const levels: Array<Dimension | 'status'> = [...(hasMembers ? ['member' as const] : []), 'project', 'agent', 'status']
        const scoped = filterRows(rows, filters)
        const names = new Map(levels.map((level) => [level, new Map<string, string>()]))
        for (const level of levels) {
            if (level === 'status') continue
            for (const group of groupRows(scoped, level, metric, range, isNarrow ? 6 : 9, t('console.charts.rest'))) {
                for (const row of group.rows) names.get(level)?.set(row[level], group.rest ? '' : group.name)
            }
        }
        const nodes = new Map<string, FlowNode>()
        const links = new Map<string, { source: string; target: string; value: number; needsPerson: boolean }>()
        const amounts = scoped.map((row) => metric === 'tasks' ? (sumRange(row.work, range) > 0 ? 1 : 0) : sumRange(row[metric], range))
        // Below this a ribbon is thinner than a hairline and its label only crowds the others.
        const least = amounts.reduce((sum, value) => sum + value, 0) * 0.002
        for (const [index, row] of scoped.entries()) {
            const value = amounts[index]
            if (value <= least) continue
            const needsPerson = row.status === 'waiting' || row.status === 'stopped'
            let source: string | null = null
            levels.forEach((level, depth) => {
                const key = level === 'status' ? row.status : names.get(level)?.get(row[level]) ?? ''
                const id = `${level}:${key}`
                const node: FlowNode = nodes.get(id) ?? {
                    name: id, depth, value: 0,
                    label: level === 'status' ? t(`console.charts.status.${row.status}`) : key || t('console.charts.rest'),
                    needsPerson: level === 'status' && needsPerson
                }
                node.value += value
                nodes.set(id, node)
                if (source !== null) {
                    const link = links.get(`${source}|${id}|${needsPerson}`) ?? { source, target: id, value: 0, needsPerson }
                    link.value += value
                    links.set(`${source}|${id}|${needsPerson}`, link)
                }
                source = id
            })
        }
        return { nodes, links: [...links.values()] }
    }, [rows, filters, range, metric, isNarrow, hasMembers, t])

    const format = useCallback((value: number) => formatMetric(metric === 'work' || metric === 'wait' ? value / 60 : value, metric), [metric])
    const option = useCallback(({ theme }: ChartContext): EChartsCoreOption => {
        const label = (id: string) => flow.nodes.get(id)?.label ?? id
        return {
            grid: [], xAxis: [], yAxis: [],
            tooltip: tooltip(theme, {
                trigger: 'item',
                formatter: (item: ChartItem) => {
                    const amount = t(`console.charts.metricValue.${metric}`, { count: format(Number(item.value)) })
                    if (item.dataType !== 'edge') return tipRow(label(item.name), amount)
                    const link = item.data as { source: string; target: string }
                    return tipRow(`${label(link.source)} → ${label(link.target)}`, amount)
                }
            }),
            series: [{
                id: 'flow', type: 'sankey', left: 2, right: isNarrow ? 56 : 96, top: 6, bottom: 6,
                nodeWidth: 5, nodeGap: isNarrow ? 9 : 13, layoutIterations: 40, draggable: false, cursor: 'pointer',
                data: [...flow.nodes.values()].map((node) => ({
                    name: node.name, depth: node.depth,
                    itemStyle: { color: node.needsPerson ? theme.accent : theme.fg, borderWidth: 0 },
                    label: {
                        color: theme.fg, fontSize: 12.5, width: isNarrow ? 72 : 180, overflow: 'truncate',
                        formatter: isNarrow ? node.label : `${node.label}  {amount|${format(node.value)}}`,
                        rich: { amount: { color: theme.hint, fontSize: 12, fontFamily: theme.font } }
                    }
                })),
                links: flow.links.map((link) => ({
                    source: link.source, target: link.target, value: link.value,
                    lineStyle: { color: link.needsPerson ? theme.accent : theme.fg, opacity: link.needsPerson ? 0.32 : 0.09, curveness: 0.5 }
                })),
                emphasis: { focus: 'trajectory', lineStyle: { opacity: 0.5 } },
                blur: { itemStyle: { opacity: 0.2 }, lineStyle: { opacity: 0.03 }, label: { opacity: 0.3 } }
            }]
        }
    }, [flow, format, metric, isNarrow, t])

    const title = t('console.charts.flow.title', { metric: t(`console.charts.metric.${metric}`) })
    return (
        <ChartPanel title={title} aside={<span>{t('console.charts.flow.legend')}</span>}>
            {flow.links.length === 0 ? <NoData height={120} /> : (
                <EChart
                    label={title}
                    height={300}
                    option={option}
                    onItemClick={(item) => {
                        if (item.dataType !== 'node') return
                        const split = item.name.indexOf(':')
                        const value = item.name.slice(split + 1)
                        if (value) onFilter({ [item.name.slice(0, split)]: value })
                    }}
                />
            )}
        </ChartPanel>
    )
}
