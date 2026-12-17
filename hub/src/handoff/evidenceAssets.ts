import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function assertSafeUuid(id: string, label: string): void {
    if (!UUID_RE.test(id)) {
        throw new Error(`Invalid ${label}`)
    }
}

/** `<dataDir>/handoff-evidence/<handoffId>/<assetId>`: both ids are store UUIDs. */
export function handoffAssetDir(dataDir: string, handoffId: string): string {
    assertSafeUuid(handoffId, 'handoffId')
    return join(dataDir, 'handoff-evidence', handoffId)
}

export function detectAllowedImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
    if (bytes.length >= 8
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
        return 'image/png'
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg'
    }
    if (bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
        return 'image/webp'
    }
    return null
}

export async function writeHandoffAssets(
    dataDir: string,
    handoffId: string,
    assets: ReadonlyArray<{ assetId: string; bytes: Buffer }>
): Promise<void> {
    if (assets.length === 0) return
    const dir = handoffAssetDir(dataDir, handoffId)
    for (const asset of assets) assertSafeUuid(asset.assetId, 'assetId')
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await Promise.all(assets.map((asset) => writeFile(join(dir, asset.assetId), asset.bytes, { mode: 0o600 })))
    } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
        throw error
    }
}

export async function readHandoffAsset(dataDir: string, handoffId: string, assetId: string): Promise<Buffer> {
    assertSafeUuid(assetId, 'assetId')
    return await readFile(join(handoffAssetDir(dataDir, handoffId), assetId))
}

export async function deleteHandoffAssets(dataDir: string, handoffId: string): Promise<void> {
    await rm(handoffAssetDir(dataDir, handoffId), { recursive: true, force: true }).catch(() => {})
}
