export const APP_VERSION = '0.30.0'

/** The git commit the executable was built from; null outside a release build. */
export const BUILD_COMMIT: string | null = process.env.DUGONG_BUILD_COMMIT || null
