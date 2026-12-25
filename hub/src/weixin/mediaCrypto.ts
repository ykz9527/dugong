import crypto from 'node:crypto'
import net from 'node:net'

/**
 * AES-128-ECB crypto and CDN URL security helpers for Weixin iLink rich media.
 *
 * Wire format follows Tencent's official iLink bot protocol:
 * - Ciphertext: AES-128-ECB with PKCS7 padding (16-byte key, no IV).
 * - Outbound `media.aes_key`: base64(utf8(32-char lowercase hex key)).
 * - Inbound `image_item.aeskey`: raw 32-char hex string (takes precedence over `media.aes_key`).
 * - Inbound `media.aes_key`: either base64(16 raw bytes) or base64(32-char ASCII hex string).
 *
 * Security invariant: keys, tokens, and signed query strings are never included
 * in error messages or log strings.
 */

export const ALLOWED_WEIXIN_ROOT_DOMAINS = ['weixin.qq.com', 'wechat.com', 'wx.qq.com'] as const
export const DEFAULT_WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

export class WeixinCdnSecurityError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'WeixinCdnSecurityError'
    }
}

export class WeixinMediaCryptoError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'WeixinMediaCryptoError'
    }
}

export class WeixinMediaTooLargeError extends Error {
    readonly maxBytes: number
    readonly actualBytes?: number

    constructor(maxBytes: number, actualBytes?: number) {
        super(
            actualBytes !== undefined
                ? `Weixin media exceeds size limit (${actualBytes} > ${maxBytes} bytes)`
                : `Weixin media exceeds size limit (${maxBytes} bytes)`
        )
        this.name = 'WeixinMediaTooLargeError'
        this.maxBytes = maxBytes
        this.actualBytes = actualBytes
    }
}

export function isOfficialWeixinHostname(hostname: string): boolean {
    const normalized = hostname.trim().toLowerCase().replace(/\.$/, '')
    if (!normalized || normalized.length > 253) return false
    if (normalized.includes('..') || net.isIP(normalized) !== 0) return false
    return ALLOWED_WEIXIN_ROOT_DOMAINS.some((root) => normalized === root || normalized.endsWith(`.${root}`))
}

/**
 * Validate and normalize a Weixin CDN base URL (preserving its path, e.g. `/c2c`).
 * Falls back to `DEFAULT_WEIXIN_CDN_BASE_URL` when empty or untrusted.
 */
export function normalizeIlinkCdnBaseUrl(raw?: string | null): string {
    const trimmed = raw?.trim()
    if (!trimmed) return DEFAULT_WEIXIN_CDN_BASE_URL
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:') return DEFAULT_WEIXIN_CDN_BASE_URL
        if (parsed.username || parsed.password) return DEFAULT_WEIXIN_CDN_BASE_URL
        if (parsed.port && parsed.port !== '443') return DEFAULT_WEIXIN_CDN_BASE_URL
        if (parsed.search || parsed.hash) return DEFAULT_WEIXIN_CDN_BASE_URL
        if (!isOfficialWeixinHostname(parsed.hostname)) return DEFAULT_WEIXIN_CDN_BASE_URL
        const cleanPath = parsed.pathname.replace(/\/+$/, '')
        return `${parsed.origin}${cleanPath}`
    } catch {
        return DEFAULT_WEIXIN_CDN_BASE_URL
    }
}

/**
 * Strictly validate any CDN upload/download URL (including server-provided
 * `full_url` / `upload_full_url` and HTTP redirect targets) against SSRF.
 */
export function validateWeixinCdnUrl(rawUrl: string): URL {
    const trimmed = rawUrl.trim()
    if (!trimmed) {
        throw new WeixinCdnSecurityError('CDN URL is empty')
    }
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        throw new WeixinCdnSecurityError('CDN URL is malformed')
    }
    if (parsed.protocol !== 'https:') {
        throw new WeixinCdnSecurityError('CDN URL must use HTTPS')
    }
    if (parsed.username || parsed.password) {
        throw new WeixinCdnSecurityError('CDN URL must not embed credentials')
    }
    if (parsed.port && parsed.port !== '443') {
        throw new WeixinCdnSecurityError('CDN URL must use standard HTTPS port')
    }
    if (!isOfficialWeixinHostname(parsed.hostname)) {
        throw new WeixinCdnSecurityError(`CDN host is not in official Weixin allowlist: ${parsed.hostname}`)
    }
    return parsed
}

/** Strip query string and fragment so signed CDN params never enter logs or errors. */
export function redactUrlForLog(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl)
        return `${parsed.origin}${parsed.pathname}`
    } catch {
        return '(invalid-url)'
    }
}

export function buildCdnDownloadUrl(encryptedQueryParam: string, cdnBaseUrl: string): string {
    const base = normalizeIlinkCdnBaseUrl(cdnBaseUrl)
    return `${base}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
}

export function buildCdnUploadUrl(params: {
    cdnBaseUrl: string
    uploadParam: string
    filekey: string
}): string {
    const base = normalizeIlinkCdnBaseUrl(params.cdnBaseUrl)
    return `${base}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`
}

/** Compute AES-128-ECB ciphertext size with PKCS7 padding (always a non-zero multiple of 16). */
export function aes128EcbPaddedSize(plaintextSize: number): number {
    if (!Number.isFinite(plaintextSize) || plaintextSize < 0) {
        throw new WeixinMediaCryptoError('Plaintext size must be non-negative')
    }
    return Math.ceil((plaintextSize + 1) / 16) * 16
}

export function encryptAes128Ecb(plaintext: Buffer, key: Buffer): Buffer {
    if (key.byteLength !== 16) {
        throw new WeixinMediaCryptoError('AES-128 key must be exactly 16 bytes')
    }
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null)
    return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

export function decryptAes128Ecb(ciphertext: Buffer, key: Buffer): Buffer {
    if (key.byteLength !== 16) {
        throw new WeixinMediaCryptoError('AES-128 key must be exactly 16 bytes')
    }
    if (ciphertext.byteLength === 0 || ciphertext.byteLength % 16 !== 0) {
        throw new WeixinMediaCryptoError('AES-128-ECB ciphertext length must be a positive multiple of 16 bytes')
    }
    try {
        const decipher = crypto.createDecipheriv('aes-128-ecb', key, null)
        return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
        throw new WeixinMediaCryptoError('Failed to decrypt Weixin CDN media payload')
    }
}

/**
 * Parse inbound Weixin media AES-128 key into a raw 16-byte buffer.
 * Supports:
 * - `hexKey`: 32-char hex string (e.g. `image_item.aeskey`, takes precedence)
 * - `base64Key`: base64(16 raw bytes) OR base64(32-char ASCII hex string)
 */
export function parseIlinkAesKey(params: {
    hexKey?: string | null
    base64Key?: string | null
}): Buffer {
    const hex = params.hexKey?.trim()
    if (hex) {
        if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
            throw new WeixinMediaCryptoError('Invalid Weixin media hex AES key format')
        }
        return Buffer.from(hex, 'hex')
    }

    const b64 = params.base64Key?.trim()
    if (!b64) {
        throw new WeixinMediaCryptoError('Missing Weixin media AES key')
    }
    const decoded = Buffer.from(b64, 'base64')
    if (decoded.byteLength === 16) {
        return decoded
    }
    if (decoded.byteLength === 32) {
        const asAscii = decoded.toString('ascii')
        if (/^[0-9a-fA-F]{32}$/.test(asAscii)) {
            return Buffer.from(asAscii, 'hex')
        }
    }
    throw new WeixinMediaCryptoError(`Invalid Weixin media AES key length (${decoded.byteLength} bytes)`)
}

/**
 * Encode a 32-char hex AES-128 key for outbound `CDNMedia.aes_key`.
 * Official iLink protocol expects base64 of the ASCII hex string (not raw bytes).
 */
export function encodeOutboundAesKey(aesKeyHex: string): string {
    const trimmed = aesKeyHex.trim()
    if (!/^[0-9a-fA-F]{32}$/.test(trimmed)) {
        throw new WeixinMediaCryptoError('Outbound AES key must be a 32-char hex string')
    }
    return Buffer.from(trimmed, 'utf8').toString('base64')
}
