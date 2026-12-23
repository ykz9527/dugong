import { useState, type CSSProperties } from 'react'
import { Link } from '@tanstack/react-router'
import { DEPLOY_RUN_ACTIVE, type DeployPull, type DeployRun, type DeployRunStatus, type DeployStep, type DeployStepStatus } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { ApiError } from '@/api/client'
import { Button } from '@/components/ui/button'
import { settingsFieldLabelClass } from '@/components/settings/SettingsPrimitives'
import { useDeployAction, useDeployRuns, useInvestigateDeployFailure } from '@/hooks/queries/useBugReports'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'

type Tone = { dot: string; text: string }

const HOT: Tone = { dot: 'bg-[var(--app-accent)]', text: 'text-[var(--app-accent)]' }
const LIVE: Tone = { dot: 'bg-[var(--app-fg)] animate-pulse', text: 'text-[var(--app-hint)]' }
const QUIET: Tone = { dot: 'bg-[var(--p-grey-3)]', text: 'text-[var(--app-hint)]' }

/** DESIGN.md §2.3: red wants a human (tap deploy, or look at what failed), black is live, grey is over. */
const RUN_TONES: Record<DeployRunStatus, Tone> = {
    checking: LIVE,
    ready: HOT,
    deploying: LIVE,
    watching: LIVE,
    done: QUIET,
    failed: HOT,
    rolled_back: HOT,
    cancelled: QUIET
}

/** Same tones per step: a finished step is over (grey), the running one is live. */
const STEP_DOTS: Record<DeployStepStatus, string> = {
    running: 'bg-[var(--app-fg)] animate-pulse',
    ok: 'bg-[var(--p-grey-3)]',
    failed: 'bg-[var(--app-accent)]',
    skipped: 'bg-[var(--p-grey-3)]'
}

/** The server's own words (it explains why it cannot), not a generic failure. */
function errorText(error: unknown, fallback: string): string {
    if (error instanceof ApiError && error.body) {
        try {
            const parsed = JSON.parse(error.body) as { error?: unknown }
            if (typeof parsed.error === 'string') return parsed.error
        } catch {
            // Not JSON.
        }
    }
    return fallback
}

function duration(startedAt: number, endedAt: number | null): string {
    const seconds = Math.max(0, Math.round(((endedAt ?? Date.now()) - startedAt) / 1000))
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}

function formatRunHeadline(pulls: readonly DeployPull[], fallback: string): string {
    if (pulls.length === 0) return fallback
    if (pulls.length === 1) {
        const pull = pulls[0]
        const label = pull.taskTitle?.trim() || pull.title?.trim() || ''
        return label ? `#${pull.number} · ${label}` : `#${pull.number}`
    }
    const first = pulls[0]
    const label = first.taskTitle?.trim() || first.title?.trim() || ''
    const numbers = pulls.map((pull) => `#${pull.number}`).join(' ')
    return label ? `${numbers} · ${label}` : numbers
}

function activeStepOf(run: DeployRun): DeployStep | null {
    if (!DEPLOY_RUN_ACTIVE.includes(run.status)) return null
    return [...run.steps].reverse().find((step) => step.status === 'running') ?? run.steps.at(-1) ?? null
}

function errorExcerptOf(run: DeployRun): string | null {
    const raw = run.error?.trim()
    if (!raw) return null
    const lines = raw.split('\n').map((line) => line.trimEnd()).filter(Boolean)
    if (lines.length <= 1) return null
    return lines.slice(1, 5).join('\n')
}

/** Pick the single latest run that actually needs attention or is in flight. */
export function selectFocusDeployRun(runs: readonly DeployRun[]): DeployRun | null {
    const activeOrReady = runs.find((run) => DEPLOY_RUN_ACTIVE.includes(run.status) || run.status === 'ready')
    if (activeOrReady) return activeOrReady
    const latest = runs[0]
    if (latest && (latest.status === 'failed' || latest.status === 'rolled_back')) {
        return latest
    }
    return null
}

function RunTechnicalDetails(props: { run: DeployRun }) {
    const { t } = useTranslation()
    const [showDetails, setShowDetails] = useState(false)
    const { run } = props
    const hasDetails = run.steps.length > 0 || Boolean(run.commit) || Boolean(run.error && run.error.includes('\n'))
    if (!hasDetails) return null

    return (
        <div>
            <button
                type="button"
                onClick={() => setShowDetails((prev) => !prev)}
                aria-expanded={showDetails}
                className="pw-eyebrow inline-flex cursor-pointer items-center gap-2 text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
            >
                <span className="pw-plus" data-open={showDetails || undefined} aria-hidden="true" />
                {t('bugReport.detailsToggle')}
            </button>
            {showDetails ? (
                <div className="mt-2.5 flex flex-col gap-3 border-t border-[var(--app-border)] pt-2.5">
                    {run.commit ? (
                        <span className="text-xs text-[var(--app-hint)]">
                            {run.baseCommit ? `${run.baseCommit.slice(0, 8)} → ` : ''}{run.commit.slice(0, 8)}
                            {run.scope ? ` · ${t(`deploy.scope.${run.scope}`)}` : ''}
                        </span>
                    ) : null}
                    {run.error && run.error.includes('\n') ? (
                        <pre className="whitespace-pre-wrap break-words font-mono text-xs text-[var(--app-hint)]">{run.error}</pre>
                    ) : null}
                    {run.steps.length > 0 ? (
                        <div className="flex flex-col gap-2">
                            <span className={settingsFieldLabelClass}>{t('deploy.steps')}</span>
                            <ol className="flex flex-col gap-2">
                                {run.steps.map((step, index) => (
                                    <li key={`${step.key}-${index}`} className="flex gap-2.5 text-[13px]">
                                        <span aria-hidden="true" className={`mt-[7px] inline-block h-1.5 w-1.5 shrink-0 rounded-full ${STEP_DOTS[step.status]}`} />
                                        <span className="min-w-0 flex-1">
                                            <span className="flex items-baseline gap-2">
                                                <span className={step.status === 'failed' ? 'text-[var(--app-accent)]' : 'text-[var(--app-fg)]'}>{step.label}</span>
                                                <span className="text-xs tabular-nums text-[var(--app-hint)]">
                                                    {step.status === 'skipped' ? t('deploy.skipped') : duration(step.startedAt, step.endedAt)}
                                                </span>
                                            </span>
                                            {step.detail ? (
                                                <span className="mt-0.5 block whitespace-pre-wrap break-words text-xs text-[var(--app-hint)]">{step.detail}</span>
                                            ) : null}
                                        </span>
                                    </li>
                                ))}
                            </ol>
                        </div>
                    ) : null}
                </div>
            ) : null}
        </div>
    )
}

function RunLinks(props: { pulls: readonly DeployPull[] }) {
    const { t } = useTranslation()
    if (props.pulls.length === 0) return null
    return (
        <div className="flex flex-col gap-1.5 text-[13px]">
            {props.pulls.map((pull) => {
                const label = pull.taskTitle?.trim() || pull.title?.trim() || null
                return (
                    <div key={pull.url} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <a href={pull.url} target="_blank" rel="noreferrer" className="pw-underline text-[var(--app-fg)]">
                            {t('bugReport.pullRequest')} #{pull.number}
                        </a>
                        {pull.sessionId ? (
                            <Link
                                to="/sessions/$sessionId"
                                params={{ sessionId: pull.sessionId }}
                                className="pw-underline text-[var(--app-fg)]"
                            >
                                {t('deploy.sourceSession')}
                            </Link>
                        ) : null}
                        {label && props.pulls.length > 1 ? (
                            <span className="truncate text-[var(--app-hint)]">{label}</span>
                        ) : null}
                    </div>
                )
            })}
        </div>
    )
}

function FocusRunCard(props: {
    run: DeployRun
    api: ApiClient | null
    workspaceUserId: string | null
}) {
    const { t } = useTranslation()
    const action = useDeployAction(props.api, props.workspaceUserId)
    const investigate = useInvestigateDeployFailure(props.api, props.workspaceUserId)
    const [investigated, setInvestigated] = useState<{ runId: string; taskId: string; sessionId: string | null } | null>(null)
    const { run } = props
    const tone = RUN_TONES[run.status]
    const activeStep = activeStepOf(run)
    const excerpt = run.status === 'failed' || run.status === 'rolled_back' ? errorExcerptOf(run) : null
    const isFailure = run.status === 'failed' || run.status === 'rolled_back'
    const currentInvestigated = investigated?.runId === run.id ? investigated : null
    const busy = action.isPending || investigate.isPending

    return (
        <div
            data-testid="deploy-focus-run"
            className={`flex flex-col gap-3 border bg-[var(--app-subtle-bg)] px-4 py-3.5 ${
                isFailure ? 'border-[var(--app-accent)]' : 'border-[var(--app-rule)]'
            }`}
        >
            <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <span aria-hidden="true" className={`mt-[8px] inline-block h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`} />
                    <div className="min-w-0 flex-1">
                        <div className="text-[15px] font-medium text-[var(--app-fg)]">
                            {formatRunHeadline(run.pulls, t('deploy.noPulls'))}
                        </div>
                        {run.error && run.status !== 'done' ? (
                            <p className="mt-0.5 text-[13px] text-[var(--app-accent)]">{run.error.split('\n')[0]}</p>
                        ) : null}
                    </div>
                </div>
                <div className="shrink-0 text-right text-xs">
                    <span className={`block font-semibold ${tone.text}`}>{t(`deploy.status.${run.status}`)}</span>
                    <span className="block tabular-nums text-[var(--app-hint)]" title={new Date(run.createdAt).toLocaleString()}>
                        {formatRelativeTime(run.updatedAt, t)}
                    </span>
                </div>
            </div>

            <div className="flex flex-col gap-3 pl-4">
                <RunLinks pulls={run.pulls} />

                {activeStep ? (
                    <div className="flex items-start gap-2 text-[13px]" data-testid="deploy-active-step">
                        <span aria-hidden="true" className={`mt-[7px] inline-block h-1.5 w-1.5 shrink-0 rounded-full ${STEP_DOTS[activeStep.status]}`} />
                        <span className="min-w-0 flex-1">
                            <span className="flex items-baseline gap-2">
                                <span className="font-medium text-[var(--app-fg)]">{activeStep.label}</span>
                                <span className="text-xs tabular-nums text-[var(--app-hint)]">
                                    {activeStep.status === 'skipped' ? t('deploy.skipped') : duration(activeStep.startedAt, activeStep.endedAt)}
                                </span>
                            </span>
                            {activeStep.detail ? (
                                <span className="mt-0.5 block whitespace-pre-wrap break-words text-xs text-[var(--app-hint)]">
                                    {activeStep.detail}
                                </span>
                            ) : null}
                        </span>
                    </div>
                ) : null}

                {excerpt ? (
                    <pre className="whitespace-pre-wrap break-words border-l-2 border-[var(--app-accent)] bg-[var(--app-bg)] px-3 py-2 font-mono text-xs text-[var(--app-fg)]">
                        {excerpt}
                    </pre>
                ) : null}

                {run.status === 'ready' ? (
                    <div className="flex flex-col gap-2">
                        <p className="text-[13px] text-[var(--app-hint)]">{t(run.scope === 'cli' ? 'deploy.confirmHintCli' : 'deploy.confirmHint')}</p>
                        <div className="flex flex-wrap gap-2">
                            <Button
                                type="button"
                                size="sm"
                                disabled={busy}
                                onClick={() => action.mutate({ kind: 'confirm', runId: run.id, ...(run.error ? { force: true } : {}) })}
                            >
                                {t('deploy.confirm')}
                            </Button>
                            <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => action.mutate({ kind: 'cancel', runId: run.id })}
                            >
                                {t('deploy.cancel')}
                            </Button>
                        </div>
                    </div>
                ) : isFailure ? (
                    <div className="flex flex-col gap-2">
                        <div className="flex flex-wrap gap-2">
                            <Button
                                type="button"
                                size="sm"
                                disabled={busy}
                                onClick={() => action.mutate({ kind: 'retry', runId: run.id })}
                            >
                                {t('deploy.retry')}
                            </Button>
                            {props.api?.investigateDeployFailure ? (
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={busy || Boolean(currentInvestigated)}
                                    onClick={() => {
                                        investigate.mutate(run.id, {
                                            onSuccess: (res) => {
                                                setInvestigated({
                                                    runId: run.id,
                                                    taskId: res.taskId,
                                                    sessionId: res.sessionId
                                                })
                                            }
                                        })
                                    }}
                                >
                                    {investigate.isPending ? t('deploy.investigating') : t('deploy.investigate')}
                                </Button>
                            ) : null}
                            <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => action.mutate({ kind: 'dismiss', runId: run.id })}
                            >
                                {t('deploy.dismiss')}
                            </Button>
                        </div>
                        {currentInvestigated ? (
                            <div
                                data-testid="deploy-investigate-notice"
                                className="flex flex-wrap items-center justify-between gap-2 border border-[var(--app-rule)] bg-[var(--app-bg)] px-3 py-2 text-[12.5px] text-[var(--app-fg)]"
                            >
                                <span>{t('deploy.investigateStarted')}</span>
                                {currentInvestigated.sessionId ? (
                                    <Link
                                        to="/sessions/$sessionId"
                                        params={{ sessionId: currentInvestigated.sessionId }}
                                        className="pw-underline font-semibold text-[var(--app-fg)]"
                                    >
                                        {t('deploy.openInvestigation')}
                                    </Link>
                                ) : null}
                            </div>
                        ) : null}
                    </div>
                ) : null}

                {action.isError ? (
                    <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                        {errorText(action.error, t('deploy.actionError'))}
                    </div>
                ) : null}
                {investigate.isError ? (
                    <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                        {errorText(investigate.error, t('deploy.actionError'))}
                    </div>
                ) : null}

                <RunTechnicalDetails run={run} />
            </div>
        </div>
    )
}

function HistoryRunRow(props: {
    run: DeployRun
    index: number
    open: boolean
    onToggle: () => void
}) {
    const { t } = useTranslation()
    const { run, open } = props
    const tone = RUN_TONES[run.status]
    const rowSubtitle = run.error && run.status !== 'done'
        ? run.error.split('\n')[0]
        : null

    return (
        <li className="pw-ledger" style={{ '--i': props.index } as CSSProperties}>
            <button
                type="button"
                onClick={props.onToggle}
                aria-expanded={open}
                className="pw-row-fill flex min-h-12 w-full cursor-pointer items-center gap-3 py-3 text-left"
            >
                <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`} />
                <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14.5px] text-[var(--app-fg)]">
                        {formatRunHeadline(run.pulls, t('deploy.noPulls'))}
                    </span>
                    {rowSubtitle ? (
                        <span className="mt-0.5 block truncate text-xs text-[var(--app-hint)]">{rowSubtitle}</span>
                    ) : null}
                </span>
                <span className="shrink-0 text-right text-xs">
                    <span className={`block font-semibold ${tone.text}`}>{t(`deploy.status.${run.status}`)}</span>
                    <span className="block tabular-nums text-[var(--app-hint)]" title={new Date(run.createdAt).toLocaleString()}>
                        {formatRelativeTime(run.updatedAt, t)}
                    </span>
                </span>
                <span className="pw-plus text-[var(--app-fg)]" data-open={open || undefined} aria-hidden="true" />
            </button>
            {open ? (
                <div className="flex flex-col gap-3 pb-4 pl-[18px]">
                    <RunLinks pulls={run.pulls} />
                    {rowSubtitle ? (
                        <p className="text-[13px] text-[var(--app-hint)]">{rowSubtitle}</p>
                    ) : null}
                    <RunTechnicalDetails run={run} />
                </div>
            ) : null}
        </li>
    )
}

/** Admins: streamlined single-focus deploy bar + collapsible history (design §4, §6.2). */
export function DeployRunList(props: { api: ApiClient | null; workspaceUserId: string | null }) {
    const { t } = useTranslation()
    const runs = useDeployRuns(props.api, props.workspaceUserId)
    const check = useDeployAction(props.api, props.workspaceUserId)
    const [showHistory, setShowHistory] = useState(false)
    const [openHistoryId, setOpenHistoryId] = useState<string | null>(null)
    const data = runs.data
    if (!data?.configured) return null

    const focusRun = selectFocusDeployRun(data.runs)
    const historyRuns = focusRun
        ? data.runs.filter((run) => run.id !== focusRun.id)
        : data.runs
    const latestLive = data.runs.find((run) => run.status === 'done') ?? null

    return (
        <div className="flex flex-col gap-3">
            {focusRun ? (
                <FocusRunCard run={focusRun} api={props.api} workspaceUserId={props.workspaceUserId} />
            ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 border border-[var(--app-border)] bg-[var(--app-bg)] px-4 py-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <span aria-hidden="true" className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--p-grey-3)]" />
                        <span className="min-w-0 truncate text-[13.5px] text-[var(--app-hint)]">
                            {latestLive
                                ? t('deploy.upToDateWith', { headline: formatRunHeadline(latestLive.pulls, t('deploy.noPulls')) })
                                : t('deploy.upToDate')}
                        </span>
                    </div>
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={check.isPending}
                        onClick={() => check.mutate({ kind: 'check' })}
                        className="shrink-0"
                    >
                        {t('deploy.check')}
                    </Button>
                </div>
            )}

            {data.paused ? <span className="text-[13px] text-[var(--app-accent)]">{t('deploy.paused')}</span> : null}
            {check.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{errorText(check.error, t('deploy.actionError'))}</div> : null}

            {historyRuns.length > 0 ? (
                <div>
                    <button
                        type="button"
                        data-testid="deploy-history-toggle"
                        onClick={() => setShowHistory((prev) => !prev)}
                        aria-expanded={showHistory}
                        className="pw-eyebrow inline-flex cursor-pointer items-center gap-2 text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
                    >
                        <span className="pw-plus" data-open={showHistory || undefined} aria-hidden="true" />
                        <span>{t('deploy.historyToggle')}</span>
                        <span className="tabular-nums">{historyRuns.length}</span>
                    </button>
                    {showHistory ? (
                        <ul className="mt-2">
                            {historyRuns.map((run, index) => (
                                <HistoryRunRow
                                    key={run.id}
                                    run={run}
                                    index={index}
                                    open={openHistoryId === run.id}
                                    onToggle={() => setOpenHistoryId((prev) => (prev === run.id ? null : run.id))}
                                />
                            ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}
        </div>
    )
}
