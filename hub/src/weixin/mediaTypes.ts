import path from 'node:path'

/**
 * MIME inference, magic-byte sniffing, filename sanitization, and size/type
 * routing rules for Weixin rich media (inbound & outbound).
 */

export const MAX_WEIXIN_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_WEIXIN_OUTBOUND_VIDEO_BYTES = 25 * 1024 * 1024
export const MAX_WEIXIN_OUTBOUND_FILE_BYTES = 25 * 1024 * 1024
export const MAX_WEIXIN_OUTBOUND_MEDIA_PER_TURN = 10

export const MAX_WEIXIN_INBOUND_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_WEIXIN_INBOUND_VIDEO_BYTES = 30 * 1024 * 1024
export const MAX_WEIXIN_INBOUND_FILE_BYTES = 30 * 1024 * 1024
export const MAX_WEIXIN_INBOUND_MEDIA_PER_MESSAGE = 6
export const MAX_WEIXIN_INBOUND_PREVIEW_BYTES = 2 * 1024 * 1024

const INLINE_WEIXIN_IMAGE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/bmp'
])

const INLINE_WEIXIN_VIDEO_MIMES = new Set([
    'video/mp4'
])

const PREVIEWABLE_IMAGE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp'
])

const EXTENSION_TO_MIME: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.avif': 'image/avif',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.flac': 'audio/flac',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.tgz': 'application/gzip',
    '.7z': 'application/x-7z-compressed',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.yaml': 'text/yaml',
    '.yml': 'text/yaml',
    '.toml': 'text/plain',
    '.csv': 'text/csv',
    '.tsv': 'text/tab-separated-values',
    '.md': 'text/markdown',
    '.markdown': 'text/markdown',
    '.txt': 'text/plain',
    '.log': 'text/plain',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.cjs': 'text/javascript',
    '.ts': 'text/typescript',
    '.tsx': 'text/typescript',
    '.jsx': 'text/javascript',
    '.py': 'text/x-python',
    '.go': 'text/x-go',
    '.rs': 'text/x-rust',
    '.java': 'text/x-java-source',
    '.c': 'text/x-c',
    '.cc': 'text/x-c++',
    '.cpp': 'text/x-c++',
    '.h': 'text/x-c',
    '.hpp': 'text/x-c++',
    '.sh': 'text/x-shellscript',
    '.bash': 'text/x-shellscript',
    '.sql': 'text/x-sql',
    '.diff': 'text/x-diff',
    '.patch': 'text/x-diff'
}

const MIME_TO_EXTENSION: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'image/avif': '.avif',
    'image/svg+xml': '.svg',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'video/x-matroska': '.mkv',
    'video/x-msvideo': '.avi',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
    'audio/flac': '.flac',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/x-tar': '.tar',
    'application/gzip': '.gz',
    'application/json': '.json',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'text/csv': '.csv'
}

const MP4_BRANDS = new Set([
    'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6',
    'mp41', 'mp42', 'mp71', 'avc1', 'avc3', 'hev1', 'hvc1',
    'mmp4', 'dash', 'msnv', 'ndas', 'ndsc', 'ndsh', 'ndsm', 'ndsp', 'ndss'
])

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
    return String.fromCharCode(...bytes.subarray(start, end))
}

export function sniffWeixinMediaMime(bytes: Uint8Array): string | null {
    if (
        bytes.length >= 8
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
        return 'image/png'
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg'
    }
    if (bytes.length >= 6) {
        const hdr = asciiSlice(bytes, 0, 6)
        if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif'
    }
    if (bytes.length >= 12 && asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WEBP') {
        return 'image/webp'
    }
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
        return 'image/bmp'
    }
    if (bytes.length >= 12 && asciiSlice(bytes, 4, 8) === 'ftyp') {
        const brand = asciiSlice(bytes, 8, 12)
        if (brand === 'avif' || brand === 'avis') return 'image/avif'
        if (brand === 'qt  ') return 'video/quicktime'
        if (brand === 'M4A ' || brand === 'M4B ' || brand === 'M4P ') return 'audio/mp4'
        if (MP4_BRANDS.has(brand)) return 'video/mp4'
    }
    if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
        const probe = asciiSlice(bytes, 0, Math.min(bytes.length, 64)).toLowerCase()
        return probe.includes('webm') ? 'video/webm' : 'video/x-matroska'
    }
    if (bytes.length >= 5 && asciiSlice(bytes, 0, 5) === '%PDF-') {
        return 'application/pdf'
    }
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) {
        return 'application/zip'
    }
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
        return 'application/gzip'
    }
    if (bytes.length >= 12 && asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WAVE') {
        return 'audio/wav'
    }
    if (bytes.length >= 4 && asciiSlice(bytes, 0, 4) === 'OggS') {
        return 'audio/ogg'
    }
    if (bytes.length >= 4 && asciiSlice(bytes, 0, 4) === 'fLaC') {
        return 'audio/flac'
    }
    if (bytes.length >= 3 && asciiSlice(bytes, 0, 3) === 'ID3') {
        return 'audio/mpeg'
    }
    return null
}

export function normalizeMimeType(mime?: string | null): string {
    if (!mime) return 'application/octet-stream'
    const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!base) return 'application/octet-stream'
    if (base === 'image/jpg') return 'image/jpeg'
    return base
}

export function getMimeFromFileName(fileName?: string | null): string {
    if (!fileName) return 'application/octet-stream'
    const ext = path.extname(fileName).toLowerCase()
    return EXTENSION_TO_MIME[ext] ?? 'application/octet-stream'
}

export function getExtensionFromMime(mimeType: string): string {
    const normalized = normalizeMimeType(mimeType)
    return MIME_TO_EXTENSION[normalized] ?? '.bin'
}

export function isPreviewableImageMime(mimeType: string): boolean {
    return PREVIEWABLE_IMAGE_MIMES.has(normalizeMimeType(mimeType))
}

function truncateUtf8(text: string, maxBytes: number): string {
    let result = ''
    let bytes = 0
    for (const ch of text) {
        const chBytes = Buffer.byteLength(ch)
        if (bytes + chBytes > maxBytes) break
        result += ch
        bytes += chBytes
    }
    return result
}

/**
 * Sanitize untrusted filenames from Weixin or generated media metadata so they
 * cannot traverse directories, inject control chars, or exceed filesystem limits.
 */
export function sanitizeWeixinFileName(
    rawName: string | null | undefined,
    fallbackStem: string,
    fallbackExt = '.bin',
    maxBytes = 120
): string {
    const rawLeaf = (rawName ?? '')
        .split(/[/\\]/)
        .filter((seg) => seg && seg !== '.' && seg !== '..')
        .pop() ?? ''
    const cleaned = rawLeaf
        .replace(/\.\.+/g, '_')
        .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+/, '')

    let candidate = cleaned || `${fallbackStem}${fallbackExt}`
    const ext = path.extname(candidate)
    if (!ext && fallbackExt) {
        candidate = `${candidate}${fallbackExt}`
    }

    const finalExt = path.extname(candidate)
    const extBytes = Buffer.byteLength(finalExt)
    if (Buffer.byteLength(candidate) <= maxBytes) {
        return candidate
    }
    if (finalExt && extBytes < maxBytes) {
        const stem = candidate.slice(0, -finalExt.length)
        const truncatedStem = truncateUtf8(stem, maxBytes - extBytes).trim() || fallbackStem
        return `${truncatedStem}${finalExt}`
    }
    return truncateUtf8(candidate, maxBytes).trim() || `${fallbackStem}${fallbackExt}`
}

export type WeixinImageDimensions = {
    width: number
    height: number
}

const MAX_REASONABLE_IMAGE_DIM = 65_535

function validDims(width: number, height: number): WeixinImageDimensions | null {
    if (!Number.isInteger(width) || !Number.isInteger(height)) return null
    if (width <= 0 || height <= 0 || width > MAX_REASONABLE_IMAGE_DIM || height > MAX_REASONABLE_IMAGE_DIM) {
        return null
    }
    return { width, height }
}

/**
 * Lightweight header-only image dimension parser (PNG, JPEG, GIF, WebP, BMP)
 * with zero native/external dependencies. Returns `null` if unknown/truncated.
 */
export function readWeixinImageDimensions(bytes: Uint8Array): WeixinImageDimensions | null {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

    // PNG: 8-byte signature + IHDR length(4) + 'IHDR'(4) + width(4 BE) + height(4 BE)
    if (
        bytes.length >= 24
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
        && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
    ) {
        return validDims(view.getUint32(16, false), view.getUint32(20, false))
    }

    // GIF87a / GIF89a: width(2 LE) at 6, height(2 LE) at 8
    if (bytes.length >= 10) {
        const hdr = asciiSlice(bytes, 0, 6)
        if (hdr === 'GIF87a' || hdr === 'GIF89a') {
            return validDims(view.getUint16(6, true), view.getUint16(8, true))
        }
    }

    // BMP: 'BM', BITMAPINFOHEADER width(4 LE signed) at 18, height(4 LE signed) at 22
    if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
        const dibSize = view.getUint32(14, true)
        if (dibSize >= 40) {
            return validDims(Math.abs(view.getInt32(18, true)), Math.abs(view.getInt32(22, true)))
        }
        if (dibSize === 12 && bytes.length >= 22) {
            return validDims(view.getUint16(18, true), view.getUint16(20, true))
        }
    }

    // WebP: RIFF....WEBP + chunk ('VP8X' | 'VP8L' | 'VP8 ')
    if (bytes.length >= 30 && asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WEBP') {
        const chunk = asciiSlice(bytes, 12, 16)
        if (chunk === 'VP8X') {
            const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
            const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
            return validDims(w, h)
        }
        if (chunk === 'VP8L' && bytes[20] === 0x2f) {
            const bits = view.getUint32(21, true)
            const w = (bits & 0x3fff) + 1
            const h = ((bits >> 14) & 0x3fff) + 1
            return validDims(w, h)
        }
        if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
            const w = view.getUint16(26, true) & 0x3fff
            const h = view.getUint16(28, true) & 0x3fff
            return validDims(w, h)
        }
    }

    // JPEG: walk markers after SOI (0xFF 0xD8) to first SOF frame header
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
        let offset = 2
        while (offset + 4 <= bytes.length) {
            if (bytes[offset] !== 0xff) break
            while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
            if (offset >= bytes.length) break
            const marker = bytes[offset]!
            offset += 1
            if (marker === 0xd9 || marker === 0xda) break // EOI / SOS
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue // standalone markers
            if (offset + 2 > bytes.length) break
            const segLen = view.getUint16(offset, false)
            if (segLen < 2 || offset + segLen > bytes.length) break
            const isSof = (marker >= 0xc0 && marker <= 0xc3)
                || (marker >= 0xc5 && marker <= 0xc7)
                || (marker >= 0xc9 && marker <= 0xcb)
                || (marker >= 0xcd && marker <= 0xcf)
            if (isSof && segLen >= 7) {
                const height = view.getUint16(offset + 3, false)
                const width = view.getUint16(offset + 5, false)
                return validDims(width, height)
            }
            offset += segLen
        }
    }

    return null
}

export function formatMediaSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export type OutboundMediaLimits = {
    maxImageBytes: number
    maxVideoBytes: number
    maxFileBytes: number
}

export type OutboundMediaClassification =
    | {
        kind: 'image' | 'video' | 'file'
        mimeType: string
        fileName: string
        downgradedToFile: boolean
    }
    | {
        kind: 'empty'
        fileName: string
    }
    | {
        kind: 'too_large'
        fileName: string
        actualBytes: number
        maxBytes: number
    }

/**
 * Decide how an outbound generated-media payload should be sent to Weixin:
 * - Safe raster images (PNG/JPEG/GIF/WebP/BMP) <= maxImageBytes -> `image`
 * - Oversized images (> maxImageBytes && <= maxFileBytes) or non-inline image types (AVIF/SVG) -> `file`
 * - MP4 videos <= maxVideoBytes -> `video`
 * - Other video formats (WebM/MOV/MKV) <= maxFileBytes -> `file`
 * - All other files (PDF, docs, code, audio, archives) <= maxFileBytes -> `file`
 * - Anything > maxFileBytes -> `too_large` (caller sends clear text notice)
 */
export function classifyOutboundWeixinMedia(params: {
    bytes: Buffer
    declaredMimeType?: string | null
    fileName?: string | null
    limits?: Partial<OutboundMediaLimits>
}): OutboundMediaClassification {
    const maxImageBytes = params.limits?.maxImageBytes ?? MAX_WEIXIN_OUTBOUND_IMAGE_BYTES
    const maxVideoBytes = params.limits?.maxVideoBytes ?? MAX_WEIXIN_OUTBOUND_VIDEO_BYTES
    const maxFileBytes = params.limits?.maxFileBytes ?? MAX_WEIXIN_OUTBOUND_FILE_BYTES

    const sniffed = sniffWeixinMediaMime(params.bytes)
    const declared = normalizeMimeType(params.declaredMimeType)
    const fromName = getMimeFromFileName(params.fileName)

    // Prefer magic-byte sniffing for binary media; fall back to declared MIME,
    // and upgrade generic `application/octet-stream` using the file extension.
    let effectiveMime = sniffed
        ?? (declared !== 'application/octet-stream' ? declared : fromName)
    if (effectiveMime === 'application/zip' && fromName !== 'application/octet-stream') {
        // Preserve Office OpenXML (.docx/.xlsx/.pptx) MIME instead of plain zip.
        effectiveMime = fromName
    }
    if (effectiveMime === 'video/mp4' && (declared === 'audio/mp4' || fromName === 'audio/mp4')) {
        // Preserve audio-only ISO-BMFF (.m4a) files so they route as FILE instead of broken VIDEO.
        effectiveMime = 'audio/mp4'
    }

    const fallbackExt = getExtensionFromMime(effectiveMime)
    const safeName = sanitizeWeixinFileName(params.fileName, 'dugong-media', fallbackExt)

    if (params.bytes.byteLength === 0) {
        return { kind: 'empty', fileName: safeName }
    }

    if (INLINE_WEIXIN_IMAGE_MIMES.has(effectiveMime)) {
        if (params.bytes.byteLength <= maxImageBytes) {
            return { kind: 'image', mimeType: effectiveMime, fileName: safeName, downgradedToFile: false }
        }
        if (params.bytes.byteLength <= maxFileBytes) {
            return { kind: 'file', mimeType: effectiveMime, fileName: safeName, downgradedToFile: true }
        }
        return {
            kind: 'too_large',
            fileName: safeName,
            actualBytes: params.bytes.byteLength,
            maxBytes: maxFileBytes
        }
    }

    if (INLINE_WEIXIN_VIDEO_MIMES.has(effectiveMime)) {
        if (params.bytes.byteLength <= maxVideoBytes) {
            return { kind: 'video', mimeType: effectiveMime, fileName: safeName, downgradedToFile: false }
        }
        if (params.bytes.byteLength <= maxFileBytes) {
            return { kind: 'file', mimeType: effectiveMime, fileName: safeName, downgradedToFile: true }
        }
        return {
            kind: 'too_large',
            fileName: safeName,
            actualBytes: params.bytes.byteLength,
            maxBytes: Math.max(maxVideoBytes, maxFileBytes)
        }
    }

    if (params.bytes.byteLength > maxFileBytes) {
        return {
            kind: 'too_large',
            fileName: safeName,
            actualBytes: params.bytes.byteLength,
            maxBytes: maxFileBytes
        }
    }

    const downgradedToFile = effectiveMime.startsWith('image/') || effectiveMime.startsWith('video/')
    return { kind: 'file', mimeType: effectiveMime, fileName: safeName, downgradedToFile }
}
