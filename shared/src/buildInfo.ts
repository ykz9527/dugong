export const APP_VERSION = '0.30.0'

/**
 * The git commit the executable was built from; null outside a release build.
 * The build inlines `process.env.DUGONG_BUILD_COMMIT`; the guard is for the
 * web app, which imports this file too and has no `process`.
 */
export const BUILD_COMMIT: string | null =
    (typeof process !== 'undefined' ? process.env.DUGONG_BUILD_COMMIT : undefined) || null
