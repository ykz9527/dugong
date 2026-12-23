import { useSyncExternalStore } from 'react'

/** DESIGN.md §2 in the hex form ECharts needs, read from the page so themes and presets follow. */
export type ChartTheme = {
    fg: string
    bg: string
    line: string
    quiet: string
    hint: string
    accent: string
    font: string
}

function readTheme(): ChartTheme {
    const style = getComputedStyle(document.documentElement)
    const read = (name: string) => style.getPropertyValue(name).trim()
    return {
        fg: read('--app-fg'),
        bg: read('--app-bg'),
        line: read('--app-border'),
        quiet: read('--p-grey-3'),
        hint: read('--app-hint'),
        accent: read('--app-accent'),
        font: getComputedStyle(document.body).fontFamily
    }
}

let current: ChartTheme | null = null
let observer: MutationObserver | null = null
const listeners = new Set<() => void>()

function getSnapshot(): ChartTheme {
    current ??= readTheme()
    return current
}

function refresh(): void {
    const next = readTheme()
    if (JSON.stringify(next) === JSON.stringify(current)) return
    current = next
    for (const listener of listeners) listener()
}

/** One observer for every chart: they share `current`, so whoever sees the change must tell the rest. */
function subscribe(onChange: () => void): () => void {
    listeners.add(onChange)
    if (!observer) {
        observer = new MutationObserver(refresh)
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] })
        // The theme may have changed while no chart was on the page.
        refresh()
    }
    return () => {
        listeners.delete(onChange)
        if (listeners.size > 0) return
        observer?.disconnect()
        observer = null
    }
}

export function useChartTheme(): ChartTheme {
    return useSyncExternalStore(subscribe, getSnapshot)
}

const hatches = new Map<string, HTMLCanvasElement>()

/** 45° hairlines: the third tone between solid and empty, instead of a second hue. */
export function hatch(color: string, size = 4): { image: HTMLCanvasElement; repeat: 'repeat' } {
    const key = `${color}:${size}`
    let image = hatches.get(key)
    if (!image) {
        image = document.createElement('canvas')
        image.width = size
        image.height = size
        const context = image.getContext('2d')
        if (context) {
            context.strokeStyle = color
            context.lineWidth = 0.8
            context.beginPath()
            for (const [x1, y1, x2, y2] of [[0, size, size, 0], [-1, 1, 1, -1], [size - 1, size + 1, size + 1, size - 1]]) {
                context.moveTo(x1, y1)
                context.lineTo(x2, y2)
            }
            context.stroke()
        }
        hatches.set(key, image)
    }
    return { image, repeat: 'repeat' }
}

/** Tooltips are HTML, and titles come from people. */
export function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

export function tipRow(label: string, value: string): string {
    return `<div style="display:flex;justify-content:space-between;gap:18px"><span>${escapeHtml(label)}</span><b>${escapeHtml(value)}</b></div>`
}

export function tipTitle(title: string, detail?: string): string {
    return `<div style="max-width:260px;white-space:normal;font-weight:600">${escapeHtml(title)}</div>`
        + (detail ? `<div style="opacity:.7">${escapeHtml(detail)}</div>` : '')
}
