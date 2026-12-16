import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** `<dataDir>/bug-reports/<reportId>/<index>`; `reportId` is a store UUID, never a client value. */
export function screenshotDir(dataDir: string, reportId: string): string {
    return join(dataDir, 'bug-reports', reportId)
}

export async function writeScreenshots(dataDir: string, reportId: string, shots: Buffer[]): Promise<void> {
    if (shots.length === 0) return
    const dir = screenshotDir(dataDir, reportId)
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await Promise.all(shots.map((bytes, index) => writeFile(join(dir, String(index)), bytes, { mode: 0o600 })))
    } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
        throw error
    }
}

export function readScreenshot(dataDir: string, reportId: string, index: number): Promise<Buffer> {
    return readFile(join(screenshotDir(dataDir, reportId), String(index)))
}
