import { useState } from 'react'
import { getFlavorLabel, type TaskQueuePulseResponse } from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import { repoBasename } from './inboxScoring'

type PulseDecisionBreakdown = {
    total: number
    proposals: number
    permissions: number
    reviews: number
    mergeable: number
    goals: number
}

type PulseStalledBreakdown = {
    total: number
    quiet: number
    quotaOrAuth: number
}

type PulseMachine = TaskQueuePulseResponse['machines'][number]
type PulseQueuedItem = TaskQueuePulseResponse['queued'][number]

function PulseMachineChip({ machine }: { machine: PulseMachine }) {
    const { t } = useTranslation()
    const degradedLabels = machine.quotaDegradedFlavors.map((flavor) =>
        getFlavorLabel(flavor as Parameters<typeof getFlavorLabel>[0])
    )
    const dotClass = !machine.online
        ? 'bg-[var(--p-grey-3)]'
        : machine.diskLow || machine.quotaDegradedFlavors.length > 0
            ? 'bg-[var(--app-accent)]'
            : 'bg-[var(--app-fg)]'

    return (
        <span
            data-testid={`pulse-machine-${machine.machineId}`}
            className="inline-flex max-w-full flex-wrap items-center gap-x-1 gap-y-0.5 tabular-nums"
            title={degradedLabels.length > 0
                ? `${machine.name}: ${t('console.pulse.quotaDegradedDetail', { agents: degradedLabels.join(', ') })}`
                : undefined}
        >
            <span className="inline-flex max-w-full items-center gap-1">
                <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                <span className={`truncate ${machine.online ? 'text-[var(--app-fg)]' : 'text-[var(--app-hint)]'}`}>
                    {machine.name}
                </span>
                <span className="shrink-0">
                    {machine.online
                        ? `${machine.running}/${machine.maxConcurrent}`
                        : t('console.pulse.offline')}
                </span>
            </span>
            {machine.diskLow ? (
                <span className="whitespace-nowrap font-semibold text-[var(--app-accent)]">
                    {t('console.pulse.diskLow')}
                </span>
            ) : null}
            {machine.quotaDegradedFlavors.length > 0 ? (
                <span className="whitespace-nowrap font-semibold text-[var(--app-accent)]">
                    {t('console.pulse.quotaDegraded')}
                </span>
            ) : null}
        </span>
    )
}

function PulseQueueDrawer(props: {
    queuedItems: PulseQueuedItem[]
    dequeuingTaskId: string | null
    dequeueError: string | null
    onClose: () => void
    onDequeue: (taskId: string) => Promise<void>
    onOpenTask: (taskId: string) => void
}) {
    const { t } = useTranslation()
    return (
        <div
            data-testid="pulse-queued-list"
            className="border border-t-0 border-[var(--app-border)] bg-[var(--app-bg)] px-3.5 py-2.5"
        >
            <div className="flex items-center justify-between gap-2 pb-2">
                <span className="pw-eyebrow text-[var(--app-fg)]">
                    {t('console.pulse.queueListHeading', { count: props.queuedItems.length })}
                </span>
                <button
                    type="button"
                    onClick={props.onClose}
                    className="cursor-pointer text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                >
                    {t('console.pulse.queueHide')}
                </button>
            </div>
            {props.dequeueError ? (
                <p role="alert" className="pb-2 text-xs text-[var(--app-accent)]">
                    {props.dequeueError}
                </p>
            ) : null}
            <div className="divide-y divide-[var(--app-border)] border-t border-[var(--app-border)]">
                {props.queuedItems.map((item) => {
                    const isDequeuing = props.dequeuingTaskId === item.taskId
                    return (
                        <div
                            key={item.taskId}
                            data-testid={`pulse-queued-row-${item.taskId}`}
                            className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]"
                        >
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                                <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-[var(--app-hint)]">
                                    #{item.position}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => props.onOpenTask(item.taskId)}
                                    className="min-w-0 cursor-pointer truncate text-left font-medium text-[var(--app-fg)] hover:underline"
                                >
                                    {item.title}
                                </button>
                                <span className="shrink-0 rounded-full border border-[var(--app-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-hint)]">
                                    {t(`console.pulse.queueReason.${item.reason}`)}
                                </span>
                                <span className="hidden shrink-0 text-xs text-[var(--app-hint)] sm:inline">
                                    {repoBasename(item.workdir)}
                                </span>
                            </div>
                            <button
                                type="button"
                                data-testid={`pulse-dequeue-${item.taskId}`}
                                disabled={isDequeuing}
                                onClick={() => void props.onDequeue(item.taskId)}
                                className="pw-ghost-sweep shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] px-3 py-0.5 text-xs font-semibold text-[var(--app-fg)] hover:text-[var(--app-bg)] disabled:opacity-50"
                            >
                                {isDequeuing ? t('console.pulse.dequeuing') : t('console.pulse.dequeue')}
                            </button>
                        </div>
                    )
                })}
            </div>
        </div>
    )
}

function buildDecisionSummaryParts(
    decisions: PulseDecisionBreakdown,
    t: ReturnType<typeof useTranslation>['t']
): string[] {
    const entries: Array<[number, string]> = [
        [decisions.proposals, 'console.pulse.decisions.proposals'],
        [decisions.permissions, 'console.pulse.decisions.permissions'],
        [decisions.reviews, 'console.pulse.decisions.reviews'],
        [decisions.mergeable, 'console.pulse.decisions.mergeable'],
        [decisions.goals, 'console.pulse.decisions.goals']
    ]
    return entries
        .filter(([count]) => count > 0)
        .map(([count, key]) => t(key, { count }))
}

export function ConsolePulseBar(props: {
    pulse: TaskQueuePulseResponse | null
    fallbackRunningCount: number
    decisions: PulseDecisionBreakdown
    stalled: PulseStalledBreakdown
    stalledFilterActive: boolean
    onToggleStalledFilter: () => void
    onJumpDecisions: () => void
    onDequeue: (taskId: string) => Promise<void>
    dequeuingTaskId: string | null
    dequeueError: string | null
    onOpenTask: (taskId: string) => void
}) {
    const { t } = useTranslation()
    const [queueExpanded, setQueueExpanded] = useState(false)

    const pulse = props.pulse
    const totalRunning = pulse ? pulse.totalRunning : props.fallbackRunningCount
    const totalCapacity = pulse ? pulse.totalCapacity : null
    const queuedItems = pulse?.queued ?? []
    const totalQueued = pulse ? pulse.totalQueued : 0
    const showQueueList = queueExpanded && queuedItems.length > 0
    const decisionParts = buildDecisionSummaryParts(props.decisions, t)

    const stalledParts: string[] = []
    if (props.stalled.quiet > 0) {
        stalledParts.push(t('console.pulse.stalled.quiet', { count: props.stalled.quiet }))
    }
    if (props.stalled.quotaOrAuth > 0) {
        stalledParts.push(t('console.pulse.stalled.quotaOrAuth', { count: props.stalled.quotaOrAuth }))
    }

    const sortedMachines = [...(pulse?.machines ?? [])].sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1
        return a.name.localeCompare(b.name)
    })

    return (
        <section
            aria-label={t('console.pulse.ariaLabel')}
            data-testid="console-pulse-bar"
            className="pw-section"
        >
            <div className="grid grid-cols-2 gap-px border border-[var(--app-border)] border-t-2 border-t-[var(--app-fg)] bg-[var(--app-border)] sm:grid-cols-4">
                <div
                    data-testid="pulse-running"
                    className="flex min-w-0 flex-col justify-between gap-2 bg-[var(--app-bg)] px-3.5 py-3"
                >
                    <div className="flex items-baseline justify-between gap-2">
                        <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.pulse.running')}</span>
                        {pulse && pulse.totalAvailableSlots > 0 ? (
                            <span className="text-[11px] tabular-nums text-[var(--app-hint)]">
                                {t('console.pulse.freeSlots', { count: pulse.totalAvailableSlots })}
                            </span>
                        ) : null}
                    </div>
                    <div className="text-[22px] font-medium leading-none tracking-[-0.02em] tabular-nums text-[var(--app-fg)]">
                        {totalCapacity !== null ? `${totalRunning} / ${totalCapacity}` : `${totalRunning}`}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--app-hint)]">
                        {sortedMachines.length > 0
                            ? sortedMachines.map((machine) => <PulseMachineChip key={machine.machineId} machine={machine} />)
                            : <span>{t('console.pulse.noMachines')}</span>}
                    </div>
                </div>

                <div
                    data-testid="pulse-queued"
                    className="flex min-w-0 flex-col justify-between gap-2 bg-[var(--app-bg)] px-3.5 py-3"
                >
                    <div className="flex items-baseline justify-between gap-2">
                        <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.pulse.queued')}</span>
                        {queuedItems.length > 0 ? (
                            <button
                                type="button"
                                data-testid="pulse-queued-toggle"
                                aria-expanded={showQueueList}
                                onClick={() => setQueueExpanded((open) => !open)}
                                className="pw-underline cursor-pointer text-[11px] font-semibold text-[var(--app-fg)]"
                            >
                                {showQueueList ? t('console.pulse.queueHide') : t('console.pulse.queueShow')}
                            </button>
                        ) : null}
                    </div>
                    <div className="text-[22px] font-medium leading-none tracking-[-0.02em] tabular-nums text-[var(--app-fg)]">
                        {totalQueued}
                    </div>
                    <div className="truncate text-[11.5px] text-[var(--app-hint)]">
                        {queuedItems.length > 0
                            ? `#${queuedItems[0].position} ${queuedItems[0].title}`
                            : t('console.pulse.queueEmpty')}
                    </div>
                </div>

                <button
                    type="button"
                    data-testid="pulse-decisions"
                    onClick={props.onJumpDecisions}
                    className="pw-row-fill flex min-w-0 cursor-pointer flex-col justify-between gap-2 bg-[var(--app-bg)] px-3.5 py-3 text-left"
                >
                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('console.pulse.decisions')}</span>
                    <div
                        className={`text-[22px] font-medium leading-none tracking-[-0.02em] tabular-nums ${
                            props.decisions.total > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'
                        }`}
                    >
                        {props.decisions.total}
                    </div>
                    <div className="truncate text-[11.5px] text-[var(--app-hint)]">
                        {decisionParts.length > 0
                            ? decisionParts.join(' · ')
                            : t('console.pulse.decisionsEmpty')}
                    </div>
                </button>

                <button
                    type="button"
                    data-testid="pulse-stalled"
                    aria-pressed={props.stalledFilterActive}
                    disabled={props.stalled.total === 0 && !props.stalledFilterActive}
                    onClick={props.onToggleStalledFilter}
                    className={`pw-row-fill flex min-w-0 flex-col justify-between gap-2 px-3.5 py-3 text-left disabled:cursor-default ${
                        props.stalledFilterActive
                            ? 'bg-[var(--app-subtle-bg)] ring-1 ring-inset ring-[var(--app-accent)]'
                            : 'bg-[var(--app-bg)]'
                    } ${props.stalled.total > 0 || props.stalledFilterActive ? 'cursor-pointer' : ''}`}
                >
                    <div className="flex items-baseline justify-between gap-2">
                        <span className={`pw-eyebrow ${props.stalled.total > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                            {t('console.pulse.stalled')}
                        </span>
                        {props.stalledFilterActive ? (
                            <span className="pw-eyebrow text-[var(--app-accent)]">{t('console.pulse.stalled.filtered')}</span>
                        ) : null}
                    </div>
                    <div
                        className={`text-[22px] font-medium leading-none tracking-[-0.02em] tabular-nums ${
                            props.stalled.total > 0 ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'
                        }`}
                    >
                        {props.stalled.total}
                    </div>
                    <div className="truncate text-[11.5px] text-[var(--app-hint)]">
                        {stalledParts.length > 0
                            ? stalledParts.join(' · ')
                            : t('console.pulse.stalled.healthy')}
                    </div>
                </button>
            </div>

            {showQueueList ? (
                <PulseQueueDrawer
                    queuedItems={queuedItems}
                    dequeuingTaskId={props.dequeuingTaskId}
                    dequeueError={props.dequeueError}
                    onClose={() => setQueueExpanded(false)}
                    onDequeue={props.onDequeue}
                    onOpenTask={props.onOpenTask}
                />
            ) : null}
        </section>
    )
}
