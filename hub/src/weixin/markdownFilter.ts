/**
 * Prepares assistant Markdown output for Weixin chat rendering:
 * - Preserves code fences, inline code, tables, horizontal rules, bold and ASCII italics.
 * - Strips constructs Weixin renders poorly: CJK italics/bold-italics, H5/H6 prefixes,
 *   and inline Markdown image links (`![alt](url)`).
 * - Splits long replies into <= 3800-char chunks along paragraph/line boundaries.
 */

const CJK_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/

export const WEIXIN_TEXT_CHUNK_LIMIT = 3800

const GENERATED_IMAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const MARKDOWN_GENERATED_IMAGE_RE = /!\[([^\]]*)\]\(\/api\/sessions\/([^/?#)\s]+)\/generated-images\/([^/?#)\s]+)\)/g

/**
 * Extract same-session generated-media references embedded as Markdown image links
 * (outside fenced code blocks). Links targeting any other session are ignored to
 * preserve strict session/user isolation.
 */
export function extractSameSessionGeneratedImageRefs(
    raw: string,
    sessionId: string
): Array<{ imageId: string; fileName: string }> {
    const refs: Array<{ imageId: string; fileName: string }> = []
    const seen = new Set<string>()
    const lines = raw.replace(/\r\n/g, '\n').split('\n')
    let inFence = false

    for (const line of lines) {
        if (line.trimStart().startsWith('```')) {
            inFence = !inFence
            continue
        }
        if (inFence) continue

        MARKDOWN_GENERATED_IMAGE_RE.lastIndex = 0
        let match: RegExpExecArray | null
        while ((match = MARKDOWN_GENERATED_IMAGE_RE.exec(line)) !== null) {
            const alt = match[1]?.trim() ?? ''
            let linkSessionId: string
            let imageId: string
            try {
                linkSessionId = decodeURIComponent(match[2] ?? '')
                imageId = decodeURIComponent(match[3] ?? '')
            } catch {
                continue
            }
            if (linkSessionId !== sessionId) continue
            if (!GENERATED_IMAGE_ID_RE.test(imageId) || seen.has(imageId)) continue
            seen.add(imageId)
            refs.push({
                imageId,
                fileName: alt || 'dugong-media'
            })
        }
    }

    return refs
}

function stripInlineUnsupported(line: string): string {
    // Strip markdown image tags while keeping non-empty alt text as a quiet label.
    let out = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt: string) => {
        const trimmed = alt.trim()
        return trimmed ? `[图片: ${trimmed}]` : ''
    })
    // Convert markdown links `[label](https://...)` into readable `label (url)` unless identical.
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_match, label: string, url: string) => {
        const cleanLabel = label.trim()
        return cleanLabel === url ? url : `${cleanLabel} (${url})`
    })
    // Strip bold-italic and single-star/underscore italics when wrapping CJK text.
    out = out.replace(/\*\*\*([^*]+)\*\*\*/g, (m, inner: string) => (CJK_RE.test(inner) ? inner : m))
    out = out.replace(/___([^_]+)___/g, (m, inner: string) => (CJK_RE.test(inner) ? inner : m))
    out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, (m, inner: string) => (CJK_RE.test(inner) ? inner : m))
    out = out.replace(/(?<!_)_([^_\n]+)_(?!_)/g, (m, inner: string) => (CJK_RE.test(inner) ? inner : m))
    return out
}

export function filterMarkdownForWeixin(raw: string): string {
    const lines = raw.replace(/\r\n/g, '\n').split('\n')
    const out: string[] = []
    let inFence = false

    for (const line of lines) {
        const trimmedStart = line.trimStart()
        if (trimmedStart.startsWith('```')) {
            inFence = !inFence
            out.push(line)
            continue
        }
        if (inFence) {
            out.push(line)
            continue
        }
        const cleanedHeading = line.replace(/^#{5,6}\s+/, '')
        out.push(stripInlineUnsupported(cleanedHeading))
    }

    return out.join('\n').trim()
}

export function splitWeixinText(text: string, maxChars = WEIXIN_TEXT_CHUNK_LIMIT): string[] {
    const trimmed = text.trim()
    if (!trimmed) return []
    if (trimmed.length <= maxChars) return [trimmed]

    const chunks: string[] = []
    let remaining = trimmed

    while (remaining.length > maxChars) {
        const slice = remaining.slice(0, maxChars)
        let cut = slice.lastIndexOf('\n\n')
        if (cut < Math.floor(maxChars * 0.4)) {
            cut = slice.lastIndexOf('\n')
        }
        if (cut < Math.floor(maxChars * 0.3)) {
            cut = maxChars
        }
        const part = remaining.slice(0, cut).trim()
        if (part) chunks.push(part)
        remaining = remaining.slice(cut).trimStart()
    }

    if (remaining.trim()) {
        chunks.push(remaining.trim())
    }
    return chunks
}
