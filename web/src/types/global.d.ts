declare const __APP_VERSION__: string

declare module 'virtual:verify-feature-map' {
    export interface VerifyFeatureMapEntry {
        file: string
        id: string
        title: string
        routes: string[]
        components: string[]
        subFeatures: string[]
        howToReach: string[]
        howToDrive: string
        pitfalls: string[]
    }

    export interface VerifyJourneyEntry {
        id: string
        title: string
        summary: string
    }

    export const verifyFeatureMap: VerifyFeatureMapEntry[]
    export const verifyJourneys: VerifyJourneyEntry[]
}
