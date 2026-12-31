import { detectHighConfidenceCorrection } from '@hapi/protocol'

/**
 * Lightweight client-side heuristic for surfacing a quiet "沉淀经验 / Save lesson"
 * hint on recent user messages that look like corrections or reusable conventions,
 * plus a high-confidence gate for silently persisting explicit standing directives
 * straight into repo feedback memory (with single-line Undo / Promote feedback).
 *
 * Intentionally conservative: zero per-message LLM calls, skipped on the opening
 * task prompt and older scrollback, and ignored on short replies or plain questions.
 */

const MIN_CORRECTION_CHARS = 6
const MAX_CORRECTION_CHARS = 600
const MAX_CORRECTION_LINES = 6

/** Only show proactive hints within the latest few messages of a thread. */
export const CORRECTION_HINT_RECENT_WINDOW = 6
/** Only auto-save high-confidence corrections on the latest few messages of a thread. */
export const AUTO_MEMORY_RECENT_WINDOW = 3
/** Client-side per-session auto-save cap (mirrors hub cap). */
export const MAX_AUTO_MEMORY_PER_SESSION = 3

const DISMISSED_STORAGE_KEY = 'hapi.correctionHint.v1.dismissed'
const HANDLED_AUTO_MEMORY_STORAGE_KEY = 'hapi.correctionAutoMemory.v1.handled'
const MAX_DISMISSED_KEYS = 200

const ZH_CORRECTION_RE = /(?:(?:^|[^对])不对|错了|搞错|弄错|理解错|写错|放错|改错|漏了|漏掉|忘了加|改回|撤回|不是让你|不是这个|我说的不是|我说的是|应该改成|应该是|别再|别用|别写死|别动|别改|别直接|别把|不要再|不要用|不要写死|不要动|不要改|不要直接|不要擅自|不要把|禁止|不允许|切忌|千万别)/
const ZH_CONVENTION_RE = /(?:(?:以后|下次|往后|之后|默认|统一|一律|总是|每次|所有)[^。！？\n]{0,20}(?:都|要|用|放|写|改|别|不要|保持|改成|走|先|加|优先|避免|选|原地|使用))|(?:记住|记一下|养成习惯|原则上|必须先|优先用|优先走)/

const EN_CORRECTION_RE = /\b(?:don'?t|do not|never|stop)\s+(?:use|put|write|edit|modify|hardcode|run|touch|push|delete|remove|add|call|create|deploy|commit)\b|\b(?:wrong|incorrect|mistake|misunderstood|revert\s+back|instead\s+of|should\s+be|should\s+have)\b|\buse\s+\S[\s\S]{1,40}\s+instead\b/i
const EN_CONVENTION_RE = /\b(?:from now on|next time|by default|as a rule|make sure to|remember to)\b|\balways\s+(?:use|run|put|write|keep|check|verify|start|include|prefer)\b|\bprefer\s+\S[\s\S]{1,30}\s+over\b/i

const DIRECTIVE_OVERRIDE_RE = /(?:以后|下次|往后|别再|别用|别写死|别动|别改|别直接|别把|不要再|不要用|不要写死|不要动|不要改|不要直接|不要擅自|不要把|禁止|不允许|千万别|改回|记住|\b(?:don'?t|do not|never|from now on|next time|always|instead)\b)/i
const BARE_COMMAND_RE = /^[/$][^\s]+$/

/** Avoid cluttering ultra-short replies ("A", "ok", "继续") with manual save controls. */
export function canOfferManualCorrection(rawText: string): boolean {
    const trimmed = rawText.trim()
    return trimmed.length >= MIN_CORRECTION_CHARS && !BARE_COMMAND_RE.test(trimmed)
}

export function looksLikeCorrectionMessage(rawText: string): boolean {
    const trimmed = rawText.trim()
    if (trimmed.length < MIN_CORRECTION_CHARS || trimmed.length > MAX_CORRECTION_CHARS) {
        return false
    }
    if (trimmed.includes('```')) return false

    const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0)
    if (nonEmptyLines.length > MAX_CORRECTION_LINES) return false
    if (BARE_COMMAND_RE.test(trimmed)) return false

    const endsWithQuestion = /[?？]$/.test(trimmed)
    if (endsWithQuestion && !DIRECTIVE_OVERRIDE_RE.test(trimmed)) {
        return false
    }

    return ZH_CORRECTION_RE.test(trimmed)
        || ZH_CONVENTION_RE.test(trimmed)
        || EN_CORRECTION_RE.test(trimmed)
        || EN_CONVENTION_RE.test(trimmed)
}

export function shouldShowCorrectionHint(input: {
    text: string
    messageIndex: number
    threadLength: number
    hasMoreMessages: boolean
    status?: string
}): boolean {
    if (input.status === 'failed' || input.status === 'sending') return false
    // Skip the opening task prompt unless older messages exist above index 0.
    if (input.messageIndex === 0 && !input.hasMoreMessages) return false
    if (input.threadLength > 0 && (input.threadLength - 1 - input.messageIndex) >= CORRECTION_HINT_RECENT_WINDOW) {
        return false
    }
    return looksLikeCorrectionMessage(input.text)
}

/**
 * High-confidence gate for silently saving explicit long-term directives from
 * recent chat messages directly into repository memory without opening a modal.
 */
export function shouldAutoSaveCorrectionMemory(input: {
    text: string
    messageIndex: number
    threadLength: number
    hasMoreMessages: boolean
    status?: string
}): boolean {
    if (input.status === 'failed' || input.status === 'sending') return false
    if (input.messageIndex === 0 && !input.hasMoreMessages) return false
    if (input.threadLength > 0 && (input.threadLength - 1 - input.messageIndex) >= AUTO_MEMORY_RECENT_WINDOW) {
        return false
    }
    return detectHighConfidenceCorrection(input.text).matched
}

export function correctionHintKey(sessionId: string, messageId: string): string {
    return `${sessionId}:${messageId}`
}

function loadBoundedKeySet(storageKey: string): Set<string> {
    if (typeof window === 'undefined') return new Set()
    try {
        const raw = window.localStorage.getItem(storageKey)
        if (!raw) return new Set()
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return new Set()
        return new Set(parsed.filter((item): item is string => typeof item === 'string'))
    } catch {
        return new Set()
    }
}

function saveBoundedKey(storageKey: string, key: string): Set<string> {
    const existing = Array.from(loadBoundedKeySet(storageKey)).filter((item) => item !== key)
    existing.push(key)
    const bounded = existing.slice(-MAX_DISMISSED_KEYS)
    if (typeof window !== 'undefined') {
        try {
            window.localStorage.setItem(storageKey, JSON.stringify(bounded))
        } catch {
            // Ignore quota / private mode failures.
        }
    }
    return new Set(bounded)
}

export function loadDismissedCorrectionHints(): Set<string> {
    return loadBoundedKeySet(DISMISSED_STORAGE_KEY)
}

export function saveDismissedCorrectionHint(key: string): Set<string> {
    return saveBoundedKey(DISMISSED_STORAGE_KEY, key)
}

export function loadHandledAutoMemories(): Set<string> {
    return loadBoundedKeySet(HANDLED_AUTO_MEMORY_STORAGE_KEY)
}

export function saveHandledAutoMemory(key: string): Set<string> {
    return saveBoundedKey(HANDLED_AUTO_MEMORY_STORAGE_KEY, key)
}
