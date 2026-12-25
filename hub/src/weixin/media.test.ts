import { afterEach, describe, expect, it } from 'bun:test'
import crypto from 'node:crypto'
import { mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AttachmentMetadata, SyncEvent } from '@hapi/protocol'
import { saveGeneratedMedia } from '../generatedMedia/store'
import { Store } from '../store'
import type { AssistantService } from '../sync/assistantService'
import { RpcTargetMissingError } from '../sync/rpcGateway'
import type { Session, SyncEngine } from '../sync/syncEngine'
import {
    IlinkApiError,
    IlinkClient,
    IlinkMessageItemType,
    IlinkMessageType,
    IlinkUploadMediaType,
    type IlinkMessageItem
} from './ilinkClient'
import { extractSameSessionGeneratedImageRefs } from './markdownFilter'
import {
    aes128EcbPaddedSize,
    decryptAes128Ecb,
    encodeOutboundAesKey,
    encryptAes128Ecb,
    normalizeIlinkCdnBaseUrl,
    parseIlinkAesKey,
    redactUrlForLog,
    validateWeixinCdnUrl,
    WeixinCdnSecurityError,
    WeixinMediaCryptoError,
    WeixinMediaTooLargeError
} from './mediaCrypto'
import { WeixinMediaStagingStore } from './mediaStore'
import {
    classifyOutboundWeixinMedia,
    readWeixinImageDimensions,
    sanitizeWeixinFileName,
    sniffWeixinMediaMime
} from './mediaTypes'
import { WeixinService } from './service'

const SAMPLE_PNG = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
])
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const SAMPLE_MP4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00
])
const SAMPLE_WEBM = Buffer.from([
    0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84,
    0x77, 0x65, 0x62, 0x6d, 0x00, 0x00, 0x00, 0x00
])
const SAMPLE_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8')

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    })
}

describe('weixin media crypto, SSRF guards & MIME routing', () => {
    it('round-trips AES-128-ECB across padding boundaries and parses all official key encodings without leaking secrets', () => {
        const keyRaw = crypto.randomBytes(16)
        const keyHex = keyRaw.toString('hex')
        const keyB64Raw = keyRaw.toString('base64')
        const keyB64Hex = encodeOutboundAesKey(keyHex)

        expect(aes128EcbPaddedSize(0)).toBe(16)
        expect(aes128EcbPaddedSize(15)).toBe(16)
        expect(aes128EcbPaddedSize(16)).toBe(32)
        expect(aes128EcbPaddedSize(17)).toBe(32)

        for (const len of [0, 1, 15, 16, 17, 64, 129]) {
            const plain = crypto.randomBytes(len)
            const cipher = encryptAes128Ecb(plain, keyRaw)
            expect(cipher.byteLength).toBe(aes128EcbPaddedSize(len))
            expect(decryptAes128Ecb(cipher, keyRaw)).toEqual(plain)
        }

        expect(parseIlinkAesKey({ hexKey: keyHex })).toEqual(keyRaw)
        expect(parseIlinkAesKey({ base64Key: keyB64Raw })).toEqual(keyRaw)
        expect(parseIlinkAesKey({ base64Key: keyB64Hex })).toEqual(keyRaw)
        // hexKey takes precedence over media.aes_key.
        const otherKeyB64 = crypto.randomBytes(16).toString('base64')
        expect(parseIlinkAesKey({ hexKey: keyHex, base64Key: otherKeyB64 })).toEqual(keyRaw)

        // Invalid key must throw without leaking the raw secret value.
        const secretBadKey = 'U1VQRVJfU0VDUkVUX0JBRF9LRVk='
        expect(() => parseIlinkAesKey({ base64Key: secretBadKey })).toThrow(WeixinMediaCryptoError)
        try {
            parseIlinkAesKey({ base64Key: secretBadKey })
        } catch (err) {
            expect(String(err)).not.toContain(secretBadKey)
        }
    })

    it('enforces official Weixin CDN hostname whitelist, HTTPS-only, and query redaction', () => {
        expect(validateWeixinCdnUrl('https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=secret').hostname)
            .toBe('novac2c.cdn.weixin.qq.com')
        expect(validateWeixinCdnUrl('https://hk.cdn.wechat.com/upload').hostname).toBe('hk.cdn.wechat.com')
        expect(validateWeixinCdnUrl('https://media.wx.qq.com/c2c/download').hostname).toBe('media.wx.qq.com')

        for (const bad of [
            'http://novac2c.cdn.weixin.qq.com/c2c/download',
            'https://127.0.0.1/c2c/download',
            'https://169.254.169.254/latest/meta-data',
            'https://[::1]/c2c/download',
            'https://evil.example.com/c2c/download',
            'https://weixin.qq.com.evil.com/c2c/download',
            'https://user:pass@novac2c.cdn.weixin.qq.com/c2c/download',
            'https://novac2c.cdn.weixin.qq.com:8443/c2c/download',
            'file:///etc/passwd'
        ]) {
            expect(() => validateWeixinCdnUrl(bad)).toThrow(WeixinCdnSecurityError)
        }

        expect(normalizeIlinkCdnBaseUrl('https://novac2c.cdn.weixin.qq.com/c2c/')).toBe('https://novac2c.cdn.weixin.qq.com/c2c')
        expect(normalizeIlinkCdnBaseUrl('https://evil.example.com/c2c')).toBe('https://novac2c.cdn.weixin.qq.com/c2c')
        expect(redactUrlForLog('https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=topsecret'))
            .toBe('https://novac2c.cdn.weixin.qq.com/c2c/download')
    })

    it('sniffs binary MIME types, sanitizes filenames, and classifies outbound media with file downgrade', () => {
        expect(sniffWeixinMediaMime(SAMPLE_PNG)).toBe('image/png')
        expect(sniffWeixinMediaMime(SAMPLE_JPEG)).toBe('image/jpeg')
        expect(sniffWeixinMediaMime(SAMPLE_MP4)).toBe('video/mp4')
        expect(sniffWeixinMediaMime(SAMPLE_WEBM)).toBe('video/webm')
        expect(sniffWeixinMediaMime(SAMPLE_PDF)).toBe('application/pdf')

        expect(sanitizeWeixinFileName('../../etc/passwd', 'fallback', '.txt')).toBe('passwd.txt')
        expect(sanitizeWeixinFileName('../..', 'fallback', '.txt')).toBe('fallback.txt')
        expect(sanitizeWeixinFileName('report\r\nname.pdf', 'fallback', '.bin')).toBe('report__name.pdf')

        // Inline PNG <= image limit -> image
        const imgOk = classifyOutboundWeixinMedia({
            bytes: SAMPLE_PNG,
            declaredMimeType: 'image/png',
            fileName: 'shot.png',
            limits: { maxImageBytes: 100, maxVideoBytes: 200, maxFileBytes: 200 }
        })
        expect(imgOk).toMatchObject({ kind: 'image', mimeType: 'image/png', downgradedToFile: false })

        // PNG > image limit but <= file limit -> downgraded to file
        const imgDowngraded = classifyOutboundWeixinMedia({
            bytes: Buffer.concat([SAMPLE_PNG, Buffer.alloc(120)]),
            declaredMimeType: 'image/png',
            fileName: 'large.png',
            limits: { maxImageBytes: 100, maxVideoBytes: 200, maxFileBytes: 200 }
        })
        expect(imgDowngraded).toMatchObject({ kind: 'file', mimeType: 'image/png', downgradedToFile: true })

        // MP4 -> video, WebM -> downgraded to file, M4A audio -> file
        expect(classifyOutboundWeixinMedia({
            bytes: SAMPLE_MP4,
            declaredMimeType: 'video/mp4',
            fileName: 'demo.mp4'
        })).toMatchObject({ kind: 'video', mimeType: 'video/mp4', downgradedToFile: false })

        expect(classifyOutboundWeixinMedia({
            bytes: SAMPLE_WEBM,
            declaredMimeType: 'video/webm',
            fileName: 'recording.webm'
        })).toMatchObject({ kind: 'file', mimeType: 'video/webm', downgradedToFile: true })

        expect(classifyOutboundWeixinMedia({
            bytes: SAMPLE_MP4,
            declaredMimeType: 'audio/mp4',
            fileName: 'voice.m4a'
        })).toMatchObject({ kind: 'file', mimeType: 'audio/mp4', downgradedToFile: false })

        // Too large -> too_large
        expect(classifyOutboundWeixinMedia({
            bytes: SAMPLE_PDF,
            declaredMimeType: 'application/octet-stream',
            fileName: 'spec.pdf',
            limits: { maxImageBytes: 10, maxVideoBytes: 10, maxFileBytes: 10 }
        })).toMatchObject({ kind: 'too_large', maxBytes: 10 })

        // Empty -> empty
        expect(classifyOutboundWeixinMedia({
            bytes: Buffer.alloc(0),
            declaredMimeType: 'text/plain',
            fileName: 'empty.txt'
        })).toMatchObject({ kind: 'empty', fileName: 'empty.txt' })
    })

    it('extracts only same-session generated-image markdown links outside code fences', () => {
        const md = [
            '![我的图](/api/sessions/sess-1/generated-images/img-aaa)',
            '![别人的图](/api/sessions/sess-other/generated-images/img-bbb)',
            '```md',
            '![代码块里](/api/sessions/sess-1/generated-images/img-ccc)',
            '```',
            '![重复](/api/sessions/sess-1/generated-images/img-aaa)'
        ].join('\n')
        expect(extractSameSessionGeneratedImageRefs(md, 'sess-1')).toEqual([
            { imageId: 'img-aaa', fileName: '我的图' }
        ])
    })
})

describe('IlinkClient CDN upload & download protocol', () => {
    it('uploads encrypted bytes via getuploadurl + CDN POST, retries 5xx, and fails fast on 4xx', async () => {
        let uploadAttempts = 0
        let capturedGetUploadReq: Record<string, unknown> | null = null
        let capturedCiphertext: Buffer | null = null

        const client = new IlinkClient({
            fetchFn: async (input, init) => {
                const url = String(input)
                if (url.includes('ilink/bot/getuploadurl')) {
                    capturedGetUploadReq = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
                    return jsonResponse({
                        upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up-param&filekey=fk'
                    })
                }
                if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload')) {
                    uploadAttempts += 1
                    capturedCiphertext = Buffer.from(init?.body as Uint8Array)
                    if (uploadAttempts === 1) {
                        return new Response('temporary error', { status: 503 })
                    }
                    return new Response('', {
                        status: 200,
                        headers: { 'x-encrypted-param': 'dl-encrypted-param-123' }
                    })
                }
                return jsonResponse({ ret: 0 })
            }
        })

        const uploaded = await client.uploadEncryptedMedia({
            baseUrl: 'https://ilinkai.weixin.qq.com',
            token: 'tok-secret',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
            toUserId: 'alice@im.wechat',
            mediaType: IlinkUploadMediaType.IMAGE,
            plaintext: SAMPLE_PNG
        })

        expect(uploadAttempts).toBe(2)
        expect(uploaded.downloadEncryptedQueryParam).toBe('dl-encrypted-param-123')
        expect(uploaded.fileSize).toBe(SAMPLE_PNG.byteLength)
        expect(uploaded.fileSizeCiphertext).toBe(aes128EcbPaddedSize(SAMPLE_PNG.byteLength))
        expect(capturedGetUploadReq).not.toBeNull()
        expect(capturedGetUploadReq!.media_type).toBe(IlinkUploadMediaType.IMAGE)
        expect(capturedGetUploadReq!.rawsize).toBe(SAMPLE_PNG.byteLength)
        expect(capturedGetUploadReq!.filesize).toBe(aes128EcbPaddedSize(SAMPLE_PNG.byteLength))
        expect(capturedGetUploadReq!.no_need_thumb).toBe(true)
        expect(capturedGetUploadReq!.rawfilemd5).toBe(crypto.createHash('md5').update(SAMPLE_PNG).digest('hex'))
        expect(capturedGetUploadReq!.aeskey).toBe(uploaded.aeskeyHex)

        // Verify uploaded ciphertext decrypts to exact original bytes.
        expect(decryptAes128Ecb(capturedCiphertext!, Buffer.from(uploaded.aeskeyHex, 'hex'))).toEqual(SAMPLE_PNG)

        // 4xx must abort on attempt 1 without retry.
        let clientErrAttempts = 0
        const client403 = new IlinkClient({
            fetchFn: async (input) => {
                const url = String(input)
                if (url.includes('getuploadurl')) {
                    return jsonResponse({ upload_param: 'up-p' })
                }
                clientErrAttempts += 1
                return new Response('forbidden', { status: 403, headers: { 'x-error-message': 'invalid token' } })
            }
        })
        await expect(client403.uploadEncryptedMedia({
            baseUrl: 'https://ilinkai.weixin.qq.com',
            token: 'tok',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
            toUserId: 'alice@im.wechat',
            mediaType: IlinkUploadMediaType.FILE,
            plaintext: SAMPLE_PDF
        })).rejects.toThrow(IlinkApiError)
        expect(clientErrAttempts).toBe(1)
    })

    it('rejects untrusted upload_full_url and SSRF redirects during CDN download, and enforces streaming byte cap', async () => {
        // Untrusted upload_full_url must be blocked before any POST.
        let posted = false
        const ssrfUploadClient = new IlinkClient({
            fetchFn: async (input) => {
                const url = String(input)
                if (url.includes('getuploadurl')) {
                    return jsonResponse({ upload_full_url: 'https://169.254.169.254/steal' })
                }
                posted = true
                return new Response('', { status: 200 })
            }
        })
        await expect(ssrfUploadClient.uploadEncryptedMedia({
            baseUrl: 'https://ilinkai.weixin.qq.com',
            token: 'tok',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
            toUserId: 'alice@im.wechat',
            mediaType: IlinkUploadMediaType.FILE,
            plaintext: SAMPLE_PDF
        })).rejects.toThrow(WeixinCdnSecurityError)
        expect(posted).toBe(false)

        // Redirect from official CDN to localhost must be blocked.
        const ssrfRedirectClient = new IlinkClient({
            fetchFn: async () => new Response(null, {
                status: 302,
                headers: { location: 'http://127.0.0.1:3006/api/sessions' }
            })
        })
        await expect(ssrfRedirectClient.downloadCdnMedia({
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
            encryptedQueryParam: 'secret-param',
            maxBytes: 1024
        })).rejects.toThrow(WeixinCdnSecurityError)

        // Streaming size cap aborts oversized chunked response without Content-Length.
        const key = crypto.randomBytes(16)
        const bigCipher = encryptAes128Ecb(Buffer.alloc(200, 0x41), key)
        const streamClient = new IlinkClient({
            fetchFn: async () => {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(bigCipher.subarray(0, 64))
                        controller.enqueue(bigCipher.subarray(64))
                        controller.close()
                    }
                })
                return new Response(stream, { status: 200 })
            }
        })
        await expect(streamClient.downloadCdnMedia({
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
            encryptedQueryParam: 'p-big',
            aesKeyHex: key.toString('hex'),
            maxBytes: 100
        })).rejects.toThrow(WeixinMediaTooLargeError)

        // Safe redirect within official Weixin CDN succeeds and decrypts cleanly.
        const smallCipher = encryptAes128Ecb(SAMPLE_PNG, key)
        let hops = 0
        const safeRedirectClient = new IlinkClient({
            fetchFn: async (input) => {
                hops += 1
                if (hops === 1) {
                    return new Response(null, {
                        status: 302,
                        headers: { location: 'https://sz.cdn.weixin.qq.com/c2c/download?encrypted_query_param=hop2' }
                    })
                }
                expect(String(input)).toContain('sz.cdn.weixin.qq.com')
                return new Response(smallCipher, { status: 200 })
            }
        })
        const decrypted = await safeRedirectClient.downloadCdnMedia({
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
            encryptedQueryParam: 'hop1',
            aesKeyBase64: encodeOutboundAesKey(key.toString('hex')),
            maxBytes: 4096
        })
        expect(decrypted).toEqual(SAMPLE_PNG)
    })
})

describe('WeixinMediaStagingStore isolation, permissions & cleanup', () => {
    const tempDirs: string[] = []
    function makeTempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix))
        tempDirs.push(dir)
        return dir
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true })
        }
    })

    it('isolates files per (namespace, workspaceUserId), sets 0o600 perms, rejects symlinks, and enforces TTL + LRU caps', async () => {
        let fakeNow = 10_000
        const root = makeTempDir('wx-stage-')
        const store = new WeixinMediaStagingStore({
            rootDir: root,
            ttlMs: 1_000,
            userMaxBytes: 100,
            globalMaxBytes: 150,
            now: () => fakeNow
        })

        const e1 = await store.stage({
            namespace: 'default',
            workspaceUserId: 'alice',
            fileName: '../hello.txt',
            mimeType: 'text/plain',
            bytes: Buffer.alloc(60, 0x61)
        })
        expect(statSync(e1.filePath).mode & 0o777).toBe(0o600)
        // Cross-user and cross-namespace reads must return null.
        expect(await store.read('default', 'bob', e1.id)).toBeNull()
        expect(await store.read('team-b', 'alice', e1.id)).toBeNull()
        expect((await store.read('default', 'alice', e1.id))?.bytes.byteLength).toBe(60)

        // Writing second 60B file for Alice exceeds userMaxBytes (100B) -> evicts oldest (e1), keeps e2.
        const e2 = await store.stage({
            namespace: 'default',
            workspaceUserId: 'alice',
            fileName: 'second.txt',
            mimeType: 'text/plain',
            bytes: Buffer.alloc(60, 0x62)
        })
        expect(await store.read('default', 'alice', e1.id)).toBeNull()
        expect((await store.read('default', 'alice', e2.id))?.bytes.byteLength).toBe(60)

        // Replace staged file with a symlink -> read must refuse.
        const decoy = join(root, 'outside-secret.txt')
        writeFileSync(decoy, 'secret')
        unlinkSync(e2.filePath)
        symlinkSync(decoy, e2.filePath)
        expect(await store.read('default', 'alice', e2.id)).toBeNull()

        // TTL expiry sweep deletes expired files on disk.
        const e3 = await store.stage({
            namespace: 'default',
            workspaceUserId: 'bob',
            fileName: 'expiring.bin',
            mimeType: 'application/octet-stream',
            bytes: Buffer.alloc(40, 0x63)
        })
        utimesSync(e3.filePath, new Date(1_000), new Date(1_000))
        fakeNow = 20_000
        const swept = await store.sweep()
        expect(swept.removedFiles).toBeGreaterThanOrEqual(1)
        expect(await store.read('default', 'bob', e3.id)).toBeNull()

        // deleteUserData removes all files for a deleted/unbound user.
        const e4 = await store.stage({
            namespace: 'default',
            workspaceUserId: 'bob',
            fileName: 'keep.bin',
            mimeType: 'application/octet-stream',
            bytes: Buffer.alloc(20, 0x64)
        })
        await store.deleteUserData('default', 'bob')
        expect(await store.read('default', 'bob', e4.id)).toBeNull()
    })
})

describe('WeixinService rich media inbound & outbound flows', () => {
    const cleanups: Array<() => Promise<void> | void> = []

    afterEach(async () => {
        while (cleanups.length > 0) {
            await cleanups.pop()?.()
        }
    })

    function setupRichHarness(opts?: {
        cdnDownloadPayloads?: Map<string, Buffer>
        cdnDownloadStatus?: Map<string, number>
        cdnUploadFail?: boolean
        getUploadUrlErrCode?: number
        chunkedRpcMissing?: boolean
        chunkedUploadThresholdBytes?: number
        maxInboundImageBytes?: number
        maxInboundFileBytes?: number
        maxOutboundImageBytes?: number
        maxOutboundVideoBytes?: number
        maxOutboundFileBytes?: number
        maxOutboundMediaPerTurn?: number
        rpcGeneratedImages?: Map<string, { content: string; mimeType: string; fileName: string }>
    }) {
        const store = new Store(':memory:')
        cleanups.push(() => store.close())

        const generatedMediaHome = mkdtempSync(join(tmpdir(), 'wx-gen-media-'))
        const mediaTempDir = mkdtempSync(join(tmpdir(), 'wx-in-media-'))
        cleanups.push(() => rmSync(generatedMediaHome, { recursive: true, force: true }))
        cleanups.push(() => rmSync(mediaTempDir, { recursive: true, force: true }))

        const alice = store.workspaceUsers.create({ namespace: 'default', name: 'Alice', paths: ['/work/alice'] })
        const bob = store.workspaceUsers.create({ namespace: 'default', name: 'Bob', paths: ['/work/bob'] })

        const events: SyncEvent[] = []
        const logs: string[] = []
        const sentItems: Array<{ to: string; item: IlinkMessageItem; contextToken?: string }> = []
        const uploadedToCdn: Array<{ mediaType: number; ciphertext: Buffer; aeskeyHex: string; filekey: string }> = []
        const cdnDownloadRequests: string[] = []

        const assistantSends: Array<{
            namespace: string
            workspaceUserId: string
            text: string
            attachments?: AttachmentMetadata[]
        }> = []
        const singleUploads: Array<{ sessionId: string; filename: string; mimeType: string; bytes: Buffer }> = []
        const chunkedUploads: Array<{ sessionId: string; filename: string; mimeType: string; bytes: Buffer; chunks: number }> = []
        const activeChunks = new Map<string, { sessionId: string; filename: string; mimeType: string; parts: Buffer[] }>()

        const assistantRow = store.sessions.getOrCreateSession('tag-alice-rich', {
            path: '/work/alice',
            host: '37.1',
            role: 'assistant',
            workspaceUserId: alice.id,
            flavor: 'codex'
        }, null, 'default')
        store.assistant.setSessionId(alice.id, 'default', assistantRow.id)

        const sessions = new Map<string, Session>([[
            assistantRow.id,
            {
                id: assistantRow.id,
                namespace: 'default',
                seq: 1,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                active: true,
                activeAt: Date.now(),
                metadata: {
                    path: '/work/alice',
                    host: '37.1',
                    role: 'assistant',
                    workspaceUserId: alice.id,
                    flavor: 'codex'
                },
                metadataVersion: 1,
                agentState: { controlledByUser: false, requests: {} },
                agentStateVersion: 1,
                thinking: false,
                thinkingAt: 0,
                model: null,
                modelReasoningEffort: null,
                effort: null,
                serviceTier: null
            }
        ]])

        const syncEngine = {
            getSession: (id: string) => sessions.get(id),
            getSessionByNamespace: (id: string, ns: string) => {
                const s = sessions.get(id)
                return s && s.namespace === ns ? s : undefined
            },
            getSessionsByNamespace: (ns: string) => [...sessions.values()].filter((s) => s.namespace === ns),
            subscribe: () => () => {},
            uploadFile: async (sessionId: string, filename: string, content: string, mimeType: string) => {
                const bytes = Buffer.from(content, 'base64')
                singleUploads.push({ sessionId, filename, mimeType, bytes })
                return { success: true, path: `/tmp/hapi-blobs/${sessionId}/${filename}` }
            },
            initChunkedUpload: async (sessionId: string, req: { filename: string; size: number; mimeType: string }) => {
                if (opts?.chunkedRpcMissing) {
                    throw new RpcTargetMissingError(`${sessionId}:uploadInit`, 'handler-not-registered')
                }
                const uploadId = `up-${crypto.randomUUID().slice(0, 8)}`
                activeChunks.set(uploadId, { sessionId, filename: req.filename, mimeType: req.mimeType, parts: [] })
                return { success: true, uploadId, chunkSize: 100, maxUploadBytes: 50 * 1024 * 1024 }
            },
            uploadFileChunk: async (_sessionId: string, uploadId: string, _index: number, content: string) => {
                const st = activeChunks.get(uploadId)
                if (!st) return { success: false, error: 'Upload not found', code: 'upload_not_found' }
                st.parts.push(Buffer.from(content, 'base64'))
                return { success: true, receivedBytes: st.parts.reduce((s, p) => s + p.byteLength, 0) }
            },
            finalizeChunkedUpload: async (sessionId: string, uploadId: string) => {
                const st = activeChunks.get(uploadId)
                activeChunks.delete(uploadId)
                if (!st) return { success: false, error: 'Upload not found', code: 'upload_not_found' }
                const bytes = Buffer.concat(st.parts)
                chunkedUploads.push({
                    sessionId,
                    filename: st.filename,
                    mimeType: st.mimeType,
                    bytes,
                    chunks: st.parts.length
                })
                return { success: true, path: `/tmp/hapi-blobs/${sessionId}/chunked-${st.filename}` }
            },
            abortChunkedUpload: async (_sessionId: string, uploadId: string) => {
                activeChunks.delete(uploadId)
                return { success: true }
            },
            deleteUploadFile: async () => ({ success: true }),
            readGeneratedImage: async (_sessionId: string, imageId: string) => {
                const entry = opts?.rpcGeneratedImages?.get(imageId)
                if (!entry) return { success: false, error: 'Generated image not found' }
                return { success: true, ...entry }
            }
        } as unknown as SyncEngine

        const assistantService = {
            findSessionId: (ns: string, uid: string) => store.assistant.getSessionId(uid, ns),
            open: async (input: { namespace: string; workspaceUserId: string }) => {
                const sid = store.assistant.getSessionId(input.workspaceUserId, input.namespace)
                if (!sid) return { type: 'error' as const, status: 404 as const, message: 'No session' }
                return { type: 'success' as const, sessionId: sid }
            },
            send: async (input: {
                namespace: string
                workspaceUserId: string
                text: string
                attachments?: AttachmentMetadata[]
            }) => {
                assistantSends.push(input)
                const sid = store.assistant.getSessionId(input.workspaceUserId, input.namespace) ?? assistantRow.id
                store.messages.addMessage(sid, {
                    role: 'user',
                    content: { type: 'text', text: input.text, attachments: input.attachments }
                })
                return { type: 'success' as const, sessionId: sid, contextSent: false }
            }
        } as unknown as AssistantService

        let lastUploadMeta: { mediaType: number; aeskeyHex: string; filekey: string } | null = null
        let uploadSeq = 0

        const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const url = String(input)
            if (url.includes('ilink/bot/getuploadurl')) {
                if (opts?.getUploadUrlErrCode !== undefined) {
                    return jsonResponse({ ret: opts.getUploadUrlErrCode, errcode: opts.getUploadUrlErrCode, errmsg: 'err' })
                }
                const body = JSON.parse(String(init?.body ?? '{}')) as {
                    media_type: number
                    aeskey: string
                    filekey: string
                }
                lastUploadMeta = { mediaType: body.media_type, aeskeyHex: body.aeskey, filekey: body.filekey }
                return jsonResponse({
                    upload_full_url: `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up-${body.filekey}&filekey=${body.filekey}`
                })
            }
            if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload')) {
                if (opts?.cdnUploadFail) {
                    return new Response('cdn down', { status: 502 })
                }
                uploadSeq += 1
                const ciphertext = Buffer.from(init?.body as Uint8Array)
                if (lastUploadMeta) {
                    uploadedToCdn.push({ ...lastUploadMeta, ciphertext })
                }
                return new Response('', {
                    status: 200,
                    headers: { 'x-encrypted-param': `dl-param-${uploadSeq}` }
                })
            }
            if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/download')) {
                cdnDownloadRequests.push(url)
                const param = new URL(url).searchParams.get('encrypted_query_param') ?? ''
                const status = opts?.cdnDownloadStatus?.get(param) ?? 200
                if (status !== 200) {
                    return new Response('error', { status })
                }
                const payload = opts?.cdnDownloadPayloads?.get(param)
                if (!payload) return new Response('not found', { status: 404 })
                return new Response(payload, { status: 200 })
            }
            if (url.includes('ilink/bot/sendmessage')) {
                const payload = JSON.parse(String(init?.body ?? '{}')) as {
                    msg?: { to_user_id?: string; context_token?: string; item_list?: IlinkMessageItem[] }
                }
                expect(payload.msg?.item_list?.length).toBe(1)
                sentItems.push({
                    to: payload.msg?.to_user_id ?? '',
                    item: payload.msg!.item_list![0],
                    contextToken: payload.msg?.context_token
                })
                return jsonResponse({ ret: 0, message_id: `srv-${sentItems.length}` })
            }
            if (url.includes('ilink/bot/getupdates')) {
                return await new Promise<Response>((_resolve, reject) => {
                    const signal = init?.signal
                    if (signal?.aborted) {
                        reject(new DOMException('Aborted', 'AbortError'))
                        return
                    }
                    signal?.addEventListener('abort', () => {
                        reject(new DOMException('Aborted', 'AbortError'))
                    }, { once: true })
                })
            }
            if (url.includes('ilink/bot/getconfig')) {
                return jsonResponse({ ret: 0, typing_ticket: 'ticket-rich' })
            }
            return jsonResponse({ ret: 0 })
        }

        const createService = () => {
            const instance = new WeixinService({
                store,
                getSyncEngine: () => syncEngine,
                getAssistantService: () => assistantService,
                publish: (event) => events.push(event),
                client: new IlinkClient({ fetchFn }),
                generatedMediaHome,
                generatedMediaRetryDelayMs: 5,
                mediaTempDir,
                chunkedUploadThresholdBytes: opts?.chunkedUploadThresholdBytes,
                maxInboundImageBytes: opts?.maxInboundImageBytes,
                maxInboundFileBytes: opts?.maxInboundFileBytes,
                maxOutboundImageBytes: opts?.maxOutboundImageBytes,
                maxOutboundVideoBytes: opts?.maxOutboundVideoBytes,
                maxOutboundFileBytes: opts?.maxOutboundFileBytes,
                maxOutboundMediaPerTurn: opts?.maxOutboundMediaPerTurn,
                log: (m) => logs.push(m),
                logError: (m, err) => logs.push(`ERR:${m}:${err instanceof Error ? err.message : String(err ?? '')}`)
            })
            cleanups.push(() => instance.stop())
            return instance
        }

        const service = createService()

        const binding = store.weixin.upsertBinding({
            namespace: 'default',
            workspaceUserId: alice.id,
            ilinkBotId: 'bot-rich@im.bot',
            ilinkUserId: 'alice_wx@im.wechat',
            botToken: 'super-secret-bot-token-xyz',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
        })

        return {
            store,
            alice,
            bob,
            binding,
            assistantSessionId: assistantRow.id,
            generatedMediaHome,
            events,
            logs,
            sentItems,
            uploadedToCdn,
            cdnDownloadRequests,
            assistantSends,
            singleUploads,
            chunkedUploads,
            service,
            createService
        }
    }

    it('downloads, decrypts, uploads and forwards inbound images, files, videos, text+image and quoted media with strict isolation', async () => {
        const imgKey = crypto.randomBytes(16)
        const fileKey = crypto.randomBytes(16)
        const vidKey = crypto.randomBytes(16)
        const refImgKey = crypto.randomBytes(16)

        const h = setupRichHarness({
            cdnDownloadPayloads: new Map([
                ['p-img-1', encryptAes128Ecb(SAMPLE_PNG, imgKey)],
                ['p-file-1', encryptAes128Ecb(SAMPLE_PDF, fileKey)],
                ['p-vid-1', encryptAes128Ecb(SAMPLE_MP4, vidKey)],
                ['p-ref-img', encryptAes128Ecb(SAMPLE_JPEG, refImgKey)]
            ])
        })

        // 1. Stranger sending an image must be dropped BEFORE any CDN fetch.
        await h.service.handleInboundMessage(h.binding.id, {
            from_user_id: 'stranger@im.wechat',
            message_type: IlinkMessageType.USER,
            item_list: [{
                type: IlinkMessageItemType.IMAGE,
                image_item: {
                    aeskey: imgKey.toString('hex'),
                    media: { encrypt_query_param: 'p-img-1' }
                }
            }]
        })
        expect(h.cdnDownloadRequests.length).toBe(0)
        expect(h.assistantSends.length).toBe(0)

        // 2. Alice sends an encrypted PNG image (using image_item.aeskey hex).
        await h.service.handleInboundMessage(h.binding.id, {
            message_id: 'wx-msg-img-1',
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-img',
            item_list: [{
                type: IlinkMessageItemType.IMAGE,
                image_item: {
                    aeskey: imgKey.toString('hex'),
                    media: { encrypt_query_param: 'p-img-1' }
                }
            }]
        })
        expect(h.singleUploads.length).toBe(1)
        expect(h.singleUploads[0].mimeType).toBe('image/png')
        expect(h.singleUploads[0].bytes).toEqual(SAMPLE_PNG)
        expect(h.assistantSends.length).toBe(1)
        expect(h.assistantSends[0].attachments?.length).toBe(1)
        expect(h.assistantSends[0].attachments?.[0].mimeType).toBe('image/png')
        expect(h.assistantSends[0].attachments?.[0].previewUrl).toStartWith('data:image/png;base64,')

        // 3. Alice sends a PDF file with traversal filename and caption "状态" (must NOT trigger /status fast-path).
        await h.service.handleInboundMessage(h.binding.id, {
            message_id: 'wx-msg-file-1',
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-file',
            item_list: [
                { type: IlinkMessageItemType.TEXT, text_item: { text: '状态' } },
                {
                    type: IlinkMessageItemType.FILE,
                    file_item: {
                        file_name: '../../docs/架构方案.pdf',
                        len: String(SAMPLE_PDF.byteLength),
                        media: {
                            encrypt_query_param: 'p-file-1',
                            aes_key: encodeOutboundAesKey(fileKey.toString('hex'))
                        }
                    }
                }
            ]
        })
        expect(h.assistantSends.length).toBe(2)
        expect(h.assistantSends[1].text).toBe('状态')
        expect(h.assistantSends[1].attachments?.[0].filename).toBe('架构方案.pdf')
        expect(h.assistantSends[1].attachments?.[0].mimeType).toBe('application/pdf')
        expect(h.assistantSends[1].attachments?.[0].previewUrl).toBeUndefined()

        // 4. Alice sends a video message.
        await h.service.handleInboundMessage(h.binding.id, {
            message_id: 'wx-msg-vid-1',
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-vid',
            item_list: [{
                type: IlinkMessageItemType.VIDEO,
                video_item: {
                    media: {
                        encrypt_query_param: 'p-vid-1',
                        aes_key: vidKey.toString('base64')
                    }
                }
            }]
        })
        expect(h.assistantSends.length).toBe(3)
        expect(h.assistantSends[2].attachments?.[0].mimeType).toBe('video/mp4')

        // 5. Alice quotes an inline media message (`ref_msg.message_item`).
        await h.service.handleInboundMessage(h.binding.id, {
            message_id: 'wx-msg-quote-inline',
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-q1',
            item_list: [{
                type: IlinkMessageItemType.TEXT,
                text_item: { text: '帮我分析这张引用的图' },
                ref_msg: {
                    title: '之前截图',
                    message_item: {
                        type: IlinkMessageItemType.IMAGE,
                        image_item: {
                            aeskey: refImgKey.toString('hex'),
                            media: { encrypt_query_param: 'p-ref-img' }
                        }
                    }
                }
            }]
        })
        expect(h.assistantSends.length).toBe(4)
        expect(h.assistantSends[3].text).toContain('[引用消息: 之前截图 | [图片]]')
        expect(h.assistantSends[3].text).toContain('帮我分析这张引用的图')
        expect(h.assistantSends[3].attachments?.[0].mimeType).toBe('image/jpeg')

        // 6. Alice sends an ID-only quote referencing her earlier image (`wx-msg-img-1`) via quote cache.
        await h.service.handleInboundMessage(h.binding.id, {
            message_id: 'wx-msg-quote-id',
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-q2',
            item_list: [{
                type: IlinkMessageItemType.TEXT,
                text_item: { text: '再看看第一张图里的细节' },
                ref_msg: { svr_id: 'wx-msg-img-1' }
            }]
        })
        expect(h.assistantSends.length).toBe(5)
        expect(h.assistantSends[4].text).toContain('[引用消息: [图片]]')
        expect(h.assistantSends[4].attachments?.[0].mimeType).toBe('image/png')

        // Sensitive credentials must never appear in logs.
        const allLogs = h.logs.join('\n')
        expect(allLogs).not.toContain('super-secret-bot-token-xyz')
        expect(allLogs).not.toContain(imgKey.toString('hex'))
        expect(allLogs).not.toContain(fileKey.toString('hex'))
    })

    it('uses chunked session upload for large inbound files and falls back to single upload when chunked RPC is unavailable', async () => {
        const key = crypto.randomBytes(16)
        const payload = Buffer.concat([SAMPLE_PDF, Buffer.alloc(240, 0x20)])

        const hChunked = setupRichHarness({
            cdnDownloadPayloads: new Map([['p-large', encryptAes128Ecb(payload, key)]]),
            chunkedUploadThresholdBytes: 120
        })
        await hChunked.service.handleInboundMessage(hChunked.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            item_list: [{
                type: IlinkMessageItemType.FILE,
                file_item: {
                    file_name: 'big.pdf',
                    media: { encrypt_query_param: 'p-large', aes_key: encodeOutboundAesKey(key.toString('hex')) }
                }
            }]
        })
        expect(hChunked.chunkedUploads.length).toBe(1)
        expect(hChunked.chunkedUploads[0].chunks).toBeGreaterThan(1)
        expect(hChunked.chunkedUploads[0].bytes).toEqual(payload)
        expect(hChunked.assistantSends[0].attachments?.[0].path).toContain('chunked-big.pdf')

        // Fallback to single upload when CLI runner doesn't support chunked upload RPC.
        const hFallback = setupRichHarness({
            cdnDownloadPayloads: new Map([['p-large', encryptAes128Ecb(payload, key)]]),
            chunkedUploadThresholdBytes: 120,
            chunkedRpcMissing: true
        })
        await hFallback.service.handleInboundMessage(hFallback.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            item_list: [{
                type: IlinkMessageItemType.FILE,
                file_item: {
                    file_name: 'big.pdf',
                    media: { encrypt_query_param: 'p-large', aes_key: encodeOutboundAesKey(key.toString('hex')) }
                }
            }]
        })
        expect(hFallback.singleUploads.length).toBe(1)
        expect(hFallback.singleUploads[0].bytes).toEqual(payload)
    })

    it('degrades gracefully on oversized inbound files and CDN download errors without forwarding empty turns', async () => {
        const key = crypto.randomBytes(16)
        const h = setupRichHarness({
            cdnDownloadPayloads: new Map([['p-big-img', encryptAes128Ecb(Buffer.alloc(300, 0x01), key)]]),
            cdnDownloadStatus: new Map([['p-404', 404]]),
            maxInboundImageBytes: 100,
            maxInboundFileBytes: 100
        })

        // Oversized image -> clear notice, no assistant send.
        await h.service.handleInboundMessage(h.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-err-1',
            item_list: [{
                type: IlinkMessageItemType.IMAGE,
                image_item: { aeskey: key.toString('hex'), media: { encrypt_query_param: 'p-big-img' } }
            }]
        })
        expect(h.assistantSends.length).toBe(0)
        expect(h.sentItems.at(-1)?.item.text_item?.text).toContain('文件过大')
        expect(h.sentItems.at(-1)?.item.text_item?.text).toContain('上限 100 B')

        // CDN 404 -> clear notice, no assistant send.
        await h.service.handleInboundMessage(h.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-err-2',
            item_list: [{
                type: IlinkMessageItemType.FILE,
                file_item: {
                    file_name: 'missing.txt',
                    media: { encrypt_query_param: 'p-404', aes_key: encodeOutboundAesKey(key.toString('hex')) }
                }
            }]
        })
        expect(h.assistantSends.length).toBe(0)
        expect(h.sentItems.at(-1)?.item.text_item?.text).toContain('HTTP 404')
    })

    it('forwards outbound display_image, display_video (MP4 + WebM fallback), display_media, RPC fallback and multi-media order', async () => {
        const rpcPngId = 'rpc-img-01'
        const h = setupRichHarness({
            maxOutboundImageBytes: 100,
            maxOutboundVideoBytes: 500,
            maxOutboundFileBytes: 500,
            rpcGeneratedImages: new Map([[
                rpcPngId,
                { content: SAMPLE_PNG.toString('base64'), mimeType: 'image/png', fileName: 'from-rpc.png' }
            ]])
        })

        // Save generated media copies into Hub's namespace-scoped cache.
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'gen-png', {
            bytes: SAMPLE_PNG,
            mimeType: 'image/png',
            fileName: 'chart.png'
        })
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'gen-large-png', {
            bytes: Buffer.concat([SAMPLE_PNG, Buffer.alloc(120)]),
            mimeType: 'image/png',
            fileName: 'oversize-inline.png'
        })
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'gen-mp4', {
            bytes: SAMPLE_MP4,
            mimeType: 'video/mp4',
            fileName: 'demo.mp4'
        })
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'gen-webm', {
            bytes: SAMPLE_WEBM,
            mimeType: 'video/webm',
            fileName: 'clip.webm'
        })
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'gen-pdf', {
            bytes: SAMPLE_PDF,
            mimeType: 'application/octet-stream',
            fileName: 'report.pdf'
        })
        // Another namespace's media must NEVER be readable even if referenced.
        await saveGeneratedMedia(h.generatedMediaHome, 'other-ns', 'other-ns-img', {
            bytes: SAMPLE_PNG,
            mimeType: 'image/png',
            fileName: 'secret.png'
        })

        // Start a Weixin turn.
        await h.service.handleInboundMessage(h.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-out',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '把图表、视频和报告发我' } }]
        })

        // Emit interleaved text + display_image + display_video (mp4 & webm) + display_media (pdf & large png) + RPC image + markdown link.
        const addAgent = (data: unknown) => {
            h.store.messages.addMessage(h.assistantSessionId, {
                role: 'agent',
                content: { type: 'codex', data }
            })
        }
        addAgent({ type: 'message', message: '第一段说明：下面依次发送图表、视频和报告。' })
        addAgent({
            type: 'generated-image',
            imageId: 'gen-png',
            fileName: 'chart.png',
            mimeType: 'image/png',
            source: { ingress: 'mcp', toolName: 'display_image' }
        })
        addAgent({
            type: 'generated-image',
            imageId: 'gen-mp4',
            fileName: 'demo.mp4',
            mimeType: 'video/mp4',
            source: { ingress: 'mcp', toolName: 'display_video' }
        })
        addAgent({
            type: 'generated-image',
            imageId: 'gen-webm',
            fileName: 'clip.webm',
            mimeType: 'video/webm',
            source: { ingress: 'mcp', toolName: 'display_video' }
        })
        addAgent({
            type: 'generated-image',
            imageId: 'gen-pdf',
            fileName: 'report.pdf',
            mimeType: 'application/octet-stream',
            source: { ingress: 'mcp', toolName: 'display_media' }
        })
        addAgent({
            type: 'generated-image',
            imageId: 'gen-large-png',
            fileName: 'oversize-inline.png',
            mimeType: 'image/png',
            source: { ingress: 'mcp', toolName: 'display_image' }
        })
        addAgent({
            type: 'message',
            message: [
                `附一张 RPC 兜底图：![rpc](/api/sessions/${h.assistantSessionId}/generated-images/${rpcPngId})`,
                '![跨会话图](/api/sessions/foreign-session/generated-images/other-ns-img)'
            ].join('\n')
        })

        h.service.handleSyncEvent({
            type: 'message-received',
            sessionId: h.assistantSessionId,
            namespace: 'default',
            message: {
                id: 'm-ready-rich',
                seq: 999,
                localId: null,
                content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } },
                createdAt: Date.now()
            }
        })
        await new Promise((r) => setTimeout(r, 40))

        // Expected chronological sequence:
        // 0: TEXT (第一段说明)
        // 1: IMAGE (chart.png)
        // 2: VIDEO (demo.mp4)
        // 3: FILE (clip.webm — downgraded from video)
        // 4: FILE (report.pdf)
        // 5: FILE (oversize-inline.png — downgraded from image)
        // 6: TEXT (附一张 RPC 兜底图)
        // 7: IMAGE (from-rpc.png — fetched via readGeneratedImage RPC; foreign-session link ignored!)
        expect(h.sentItems.map((s) => s.item.type)).toEqual([
            IlinkMessageItemType.TEXT,
            IlinkMessageItemType.IMAGE,
            IlinkMessageItemType.VIDEO,
            IlinkMessageItemType.FILE,
            IlinkMessageItemType.FILE,
            IlinkMessageItemType.FILE,
            IlinkMessageItemType.TEXT,
            IlinkMessageItemType.IMAGE
        ])

        expect(h.sentItems[0].item.text_item?.text).toContain('第一段说明')
        expect(h.sentItems[1].item.image_item?.mid_size).toBe(aes128EcbPaddedSize(SAMPLE_PNG.byteLength))
        expect(h.sentItems[1].item.image_item?.hd_size).toBe(aes128EcbPaddedSize(SAMPLE_PNG.byteLength))
        expect(h.sentItems[1].item.image_item?.aeskey).toBe(h.uploadedToCdn[0].aeskeyHex)
        expect(h.sentItems[1].item.image_item?.thumb_width).toBe(1)
        expect(h.sentItems[1].item.image_item?.thumb_height).toBe(1)
        expect(h.sentItems[1].item.image_item?.media?.encrypt_type).toBe(1)
        expect(h.sentItems[2].item.video_item?.video_size).toBe(aes128EcbPaddedSize(SAMPLE_MP4.byteLength))
        expect(h.sentItems[3].item.file_item?.file_name).toBe('clip.webm')
        expect(h.sentItems[3].item.file_item?.len).toBe(String(SAMPLE_WEBM.byteLength))
        expect(h.sentItems[4].item.file_item?.file_name).toBe('report.pdf')
        expect(h.sentItems[4].item.file_item?.len).toBe(String(SAMPLE_PDF.byteLength))
        expect(h.sentItems[5].item.file_item?.file_name).toBe('oversize-inline.png')
        expect(h.sentItems[7].item.image_item?.mid_size).toBe(aes128EcbPaddedSize(SAMPLE_PNG.byteLength))
        expect(h.sentItems[7].item.image_item?.hd_size).toBe(aes128EcbPaddedSize(SAMPLE_PNG.byteLength))
        expect(h.sentItems[7].item.image_item?.thumb_width).toBe(1)
        expect(h.sentItems[7].item.image_item?.thumb_height).toBe(1)

        // Verify lightweight header dimension parsing across PNG / GIF / JPEG / invalid bytes.
        expect(readWeixinImageDimensions(SAMPLE_PNG)).toEqual({ width: 1, height: 1 })
        const gifHdr = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x80, 0x02, 0xe0, 0x01])
        expect(readWeixinImageDimensions(gifHdr)).toEqual({ width: 640, height: 480 })
        const jpegSof0 = Buffer.from([
            0xff, 0xd8,
            0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
            0xff, 0xc0, 0x00, 0x0b, 0x08, 0x04, 0x65, 0x07, 0xd1, 0x03, 0x01, 0x11, 0x00
        ])
        expect(readWeixinImageDimensions(jpegSof0)).toEqual({ width: 2001, height: 1125 })
        expect(readWeixinImageDimensions(Buffer.from('not-an-image'))).toBeNull()

        // Verify every uploaded CDN ciphertext decrypts with the exact aes_key put into sendmessage!
        const mediaSent = h.sentItems.filter((s) => s.item.type !== IlinkMessageItemType.TEXT)
        expect(mediaSent.length).toBe(h.uploadedToCdn.length)
        for (let i = 0; i < mediaSent.length; i += 1) {
            const wireMedia = mediaSent[i].item.image_item?.media
                ?? mediaSent[i].item.video_item?.media
                ?? mediaSent[i].item.file_item?.media
            expect(wireMedia?.aes_key).toBe(encodeOutboundAesKey(h.uploadedToCdn[i].aeskeyHex))
            const parsedKey = parseIlinkAesKey({ base64Key: wireMedia?.aes_key })
            expect(decryptAes128Ecb(h.uploadedToCdn[i].ciphertext, parsedKey).byteLength).toBeGreaterThan(0)
        }
    })

    it('degrades outbound oversized/missing/failed media and per-turn overflow into clear Chinese notices without silent drops', async () => {
        const h = setupRichHarness({
            maxOutboundImageBytes: 50,
            maxOutboundVideoBytes: 50,
            maxOutboundFileBytes: 50,
            maxOutboundMediaPerTurn: 2,
            cdnUploadFail: true
        })

        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'too-big', {
            bytes: Buffer.alloc(120, 0x55),
            mimeType: 'application/octet-stream',
            fileName: 'huge.zip'
        })
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'small-fail', {
            bytes: SAMPLE_PNG,
            mimeType: 'image/png',
            fileName: 'ok-size.png'
        })
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'third-item', {
            bytes: SAMPLE_PNG,
            mimeType: 'image/png',
            fileName: 'extra.png'
        })

        await h.service.handleInboundMessage(h.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-deg',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '发文件' } }]
        })

        const addGen = (imageId: string, fileName: string) => {
            h.store.messages.addMessage(h.assistantSessionId, {
                role: 'agent',
                content: { type: 'codex', data: { type: 'generated-image', imageId, fileName } }
            })
        }
        addGen('too-big', 'huge.zip')
        addGen('small-fail', 'ok-size.png')
        addGen('third-item', 'extra.png')

        h.service.handleSyncEvent({
            type: 'message-received',
            sessionId: h.assistantSessionId,
            namespace: 'default',
            message: {
                id: 'm-ready-deg',
                seq: 500,
                localId: null,
                content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } },
                createdAt: Date.now()
            }
        })
        await new Promise((r) => setTimeout(r, 40))

        expect(h.sentItems.length).toBe(1)
        const notice = h.sentItems[0].item.text_item?.text ?? ''
        expect(notice).toContain('huge.zip')
        expect(notice).toContain('附件过大未通过微信发送')
        expect(notice).toContain('ok-size.png')
        expect(notice).toContain('HTTP 502')
        expect(notice).toContain('另有 1 个附件未通过微信发送')
        expect(notice).not.toContain('super-secret-bot-token-xyz')
    })

    it('marks binding expired when getuploadurl returns stale token errcode -14', async () => {
        const h = setupRichHarness({ getUploadUrlErrCode: -14 })
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'stale-png', {
            bytes: SAMPLE_PNG,
            mimeType: 'image/png',
            fileName: 'a.png'
        })

        await h.service.handleInboundMessage(h.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-stale',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '发图' } }]
        })
        h.store.messages.addMessage(h.assistantSessionId, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'generated-image', imageId: 'stale-png', fileName: 'a.png', mimeType: 'image/png' } }
        })
        h.service.handleSyncEvent({
            type: 'message-received',
            sessionId: h.assistantSessionId,
            namespace: 'default',
            message: {
                id: 'm-ready-stale',
                seq: 600,
                localId: null,
                content: { role: 'agent', content: { type: 'event', data: { type: 'ready' } } },
                createdAt: Date.now()
            }
        })
        await new Promise((r) => setTimeout(r, 30))

        expect(h.store.weixin.getById(h.binding.id)?.status).toBe('expired')
    })

    it('recovers and delivers both text and generated media when ready occurs during hub restart', async () => {
        const h = setupRichHarness()
        await saveGeneratedMedia(h.generatedMediaHome, 'default', 'restart-shot-1', {
            bytes: SAMPLE_PNG,
            mimeType: 'image/png',
            fileName: 'verify.png'
        })

        await h.service.handleInboundMessage(h.binding.id, {
            from_user_id: 'alice_wx@im.wechat',
            message_type: IlinkMessageType.USER,
            context_token: 'ctx-rich-restart',
            item_list: [{ type: IlinkMessageItemType.TEXT, text_item: { text: '重启后给我发截图' } }]
        })
        await h.service.stop()

        h.store.messages.addMessage(h.assistantSessionId, {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: '已重启完成，附上验证截图：' } }
        })
        h.store.messages.addMessage(h.assistantSessionId, {
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'generated-image', imageId: 'restart-shot-1', fileName: 'verify.png', mimeType: 'image/png' }
            }
        })
        h.store.messages.addMessage(h.assistantSessionId, {
            role: 'agent',
            content: { type: 'event', data: { type: 'ready' } }
        })

        const restarted = h.createService()
        restarted.start()
        await new Promise((r) => setTimeout(r, 40))

        expect(h.sentItems.length).toBe(2)
        expect(h.sentItems[0].item.type).toBe(IlinkMessageItemType.TEXT)
        expect(h.sentItems[0].item.text_item?.text).toBe('已重启完成，附上验证截图：')
        expect(h.sentItems[1].item.type).toBe(IlinkMessageItemType.IMAGE)
        expect(h.sentItems[1].contextToken).toBe('ctx-rich-restart')
        expect(h.store.weixin.getActiveTurn(h.assistantSessionId)).toBeNull()
        expect(h.logs.join('\n')).not.toContain('super-secret-bot-token-xyz')

        // Second restart must not duplicate text or media.
        await restarted.stop()
        const restartedAgain = h.createService()
        restartedAgain.start()
        await new Promise((r) => setTimeout(r, 30))
        expect(h.sentItems.length).toBe(2)
    })
})
