import { createHash } from 'node:crypto'

/**
 * The error fingerprint of a report (design §2.1): two reports with the same
 * one are the same bug. Taken from the most telling error in the context: the
 * first uncaught browser error, else the first hub ERROR line; ids, numbers
 * and times are stripped so the template is what matches. The route goes in
 * too, with ids stripped. No error at all: no signature, the model decides.
 */

type ContextShape = {
    client?: { route?: unknown; events?: Array<{ kind?: unknown; message?: unknown }> }
    logs?: Array<{ level?: unknown; text?: unknown }>
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const HEX = /\b[0-9a-f]{12,}\b/gi
const NUMBER = /\d+/g
const ISO_TIME = /\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g

export function normalizeErrorText(text: string): string {
    return text
        .replace(ISO_TIME, '<t>')
        .replace(UUID, '<id>')
        .replace(HEX, '<id>')
        .replace(NUMBER, '<n>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300)
}

function routeTemplate(route: unknown): string {
    if (typeof route !== 'string') return ''
    const path = route.split('?')[0] ?? ''
    return path.replace(UUID, ':id').replace(/\/[0-9a-f]{12,}/gi, '/:id')
}

function firstError(context: ContextShape): string | null {
    const events = context.client?.events ?? []
    const browser = events.find((event) => (event.kind === 'error' || event.kind === 'rejection') && typeof event.message === 'string')
    if (browser && typeof browser.message === 'string') return `web:${normalizeErrorText(browser.message)}`
    const hub = (context.logs ?? []).find((line) => line.level === 'error' && typeof line.text === 'string')
    if (hub && typeof hub.text === 'string') return `hub:${normalizeErrorText(hub.text)}`
    return null
}

export function computeBugSignature(context: unknown): string | null {
    if (!context || typeof context !== 'object') return null
    const shape = context as ContextShape
    const error = firstError(shape)
    if (!error) return null
    return createHash('sha256').update(`${routeTemplate(shape.client?.route)}\n${error}`).digest('hex').slice(0, 32)
}
