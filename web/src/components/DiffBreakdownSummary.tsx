import type { DiffBreakdown } from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

function formatLineDelta(added: number, removed: number): string | null {
    if (added > 0 && removed > 0) return `+${added}/-${removed}`
    if (added > 0) return `+${added}`
    if (removed > 0) return `-${removed}`
    return null
}

function formatDiffBreakdownText(
    breakdown: DiffBreakdown,
    labels: { source: string; tests: string; generated: string }
): string | null {
    const segments: string[] = []
    const buckets: Array<{ label: string; added: number; removed: number }> = [
        { label: labels.source, added: breakdown.source.added, removed: breakdown.source.removed },
        { label: labels.tests, added: breakdown.tests.added, removed: breakdown.tests.removed },
        { label: labels.generated, added: breakdown.generated.added, removed: breakdown.generated.removed }
    ]

    for (const bucket of buckets) {
        const delta = formatLineDelta(bucket.added, bucket.removed)
        if (delta) {
            segments.push(`${bucket.label} ${delta}`)
        }
    }

    return segments.length > 0 ? segments.join(' · ') : null
}

export function DiffBreakdownSummary(props: {
    breakdown: DiffBreakdown
    className?: string
}) {
    const { t } = useTranslation()
    const text = formatDiffBreakdownText(props.breakdown, {
        source: t('diffBreakdown.source'),
        tests: t('diffBreakdown.tests'),
        generated: t('diffBreakdown.generated')
    })

    if (!text) return null

    return (
        <span
            data-testid="diff-breakdown"
            className={cn('tabular-nums text-[var(--app-hint)]', props.className)}
        >
            {text}
        </span>
    )
}
