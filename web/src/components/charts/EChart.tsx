import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EChartsCoreOption, EChartsType } from 'echarts/core'
import { echarts } from './echarts'
import { useChartTheme, type ChartTheme } from './chartTheme'

/** The parts of an ECharts event or tooltip argument the console reads. */
export type ChartItem = {
    name: string
    value: unknown
    data: unknown
    dataIndex: number
    seriesId?: string
    seriesName?: string
    seriesIndex?: number
    dataType?: string
}

export type ChartContext = { theme: ChartTheme; width: number; height: number }

/**
 * One chart in the page's own look. `option` gets the colours and the size;
 * series, axes and grids need an `id`, which is how an update animates from
 * the old values instead of redrawing.
 */
export function EChart(props: {
    label: string
    height: number
    option: (context: ChartContext) => EChartsCoreOption
    onItemClick?: (item: ChartItem) => void
    /** A click anywhere in the plot, item or not, in category/value coordinates. */
    onPlotClick?: (x: number, y: number) => void
}) {
    const { label, height, option, onItemClick, onPlotClick } = props
    const theme = useChartTheme()
    const elementRef = useRef<HTMLDivElement>(null)
    const chartRef = useRef<EChartsType | null>(null)
    const [width, setWidth] = useState(0)
    const handlers = useRef({ onItemClick, onPlotClick })
    useEffect(() => {
        handlers.current = { onItemClick, onPlotClick }
    })

    useLayoutEffect(() => {
        const element = elementRef.current
        if (!element) return
        const chart = echarts.init(element, null, { renderer: 'svg' })
        chartRef.current = chart
        chart.on('click', (event) => handlers.current.onItemClick?.(event as ChartItem))
        chart.getZr().on('click', (event) => {
            const point = [event.offsetX, event.offsetY]
            if (!handlers.current.onPlotClick || !chart.containPixel({ gridIndex: 0 }, point)) return
            const [x, y] = chart.convertFromPixel({ gridIndex: 0 }, point)
            handlers.current.onPlotClick(x, y)
        })
        setWidth(element.clientWidth)
        const observer = typeof ResizeObserver === 'undefined'
            ? null
            : new ResizeObserver(() => {
                chart.resize()
                setWidth(element.clientWidth)
            })
        observer?.observe(element)
        return () => {
            observer?.disconnect()
            chart.dispose()
            chartRef.current = null
        }
    }, [])

    useLayoutEffect(() => {
        const chart = chartRef.current
        if (!chart || width === 0) return
        chart.setOption({
            textStyle: { fontFamily: theme.font, color: theme.hint },
            animation: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
            animationDuration: 700,
            animationEasing: 'cubicInOut',
            animationDurationUpdate: 450,
            animationEasingUpdate: 'cubicInOut',
            ...option({ theme, width, height })
        }, { replaceMerge: ['series', 'xAxis', 'yAxis', 'grid'] })
    }, [option, theme, width, height])

    return <div ref={elementRef} role="img" aria-label={label} style={{ height }} className="w-full" />
}

export function tooltip(theme: ChartTheme, extra: Record<string, unknown>): Record<string, unknown> {
    return {
        backgroundColor: theme.fg,
        borderWidth: 0,
        borderRadius: 0,
        padding: [8, 11],
        textStyle: { color: theme.bg, fontSize: 12, fontFamily: theme.font },
        extraCssText: 'box-shadow:none',
        confine: true,
        transitionDuration: 0.15,
        ...extra
    }
}
