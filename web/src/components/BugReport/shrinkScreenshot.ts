import { BUG_REPORT_SCREENSHOT_TYPES } from '@hapi/protocol'

export type ScreenshotType = typeof BUG_REPORT_SCREENSHOT_TYPES[number]

/** Longest side kept; a phone screenshot at 3x is ~2500 px tall. */
const MAX_SIDE = 2560
/** Below this, a supported image goes as it is. */
const KEEP_BYTES = 2 * 1024 * 1024

/**
 * Make a picked or pasted image small enough to send instead of refusing it:
 * phone photos and HEIC images are re-encoded as JPEG at most 2560 px on the
 * long side. Returns null when the browser cannot decode the file at all.
 */
export async function shrinkScreenshot(file: Blob): Promise<{ blob: Blob; mimeType: ScreenshotType } | null> {
    const supported = (BUG_REPORT_SCREENSHOT_TYPES as readonly string[]).includes(file.type)
    if (supported && file.size <= KEEP_BYTES) {
        return { blob: file, mimeType: file.type as ScreenshotType }
    }
    if (file.type === 'image/gif') {
        // Re-encoding would drop the animation; send it if it fits.
        return { blob: file, mimeType: 'image/gif' }
    }

    let bitmap: ImageBitmap
    try {
        bitmap = await createImageBitmap(file)
    } catch {
        return supported ? { blob: file, mimeType: file.type as ScreenshotType } : null
    }
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) {
        bitmap.close()
        return null
    }
    // JPEG has no alpha: paint white under transparent screenshots.
    context.fillStyle = '#fff'
    context.fillRect(0, 0, width, height)
    context.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    return blob ? { blob, mimeType: 'image/jpeg' } : null
}
