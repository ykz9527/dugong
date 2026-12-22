import { useState, type CSSProperties } from 'react'
import { Link } from '@tanstack/react-router'
import { DEPLOY_RUN_ACTIVE, type DeployPull, type DeployRun, type DeployRunStatus, type DeployStep, type DeployStepStatus } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { ApiError } from '@/api/client'
import { Button } from '@/components/ui/button'
import { settingsFieldLabelClass } from '@/components/settings/SettingsPrimitives'
import { useDeployAction, useDeployRuns } from '@/hooks/queries/useBugReports'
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

function RunDetail(props: { run: DeployRun; api: ApiClient | null; workspaceUserId: string | null }) {
    const { t } = useTranslation()
    const action = useDeployAction(props.api, props.workspaceUserId)
    const [showDetails, setShowDetails] = useState(false)
    const { run } = props
    const activeStep = activeStepOf(run)
    const hasDetails = run.steps.length > 0 || Boolean(run.commit) || Boolean(run.error && run.error.includes('\n'))

    return (
        <div className="flex flex-col gap-3 pb-4 pl-[18px]">
            <div className="flex flex-col gap-1.5 text-[13px]">
                {run.pulls.map((pull) => {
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
                            {label && run.pulls.length > 1 ? (
                                <span className="truncate text-[var(--app-hint)]">{label}</span>
                            ) : null}
                        </div>
                    )
                })}
            </div>

            {run.error && run.status !== 'done' ? (
                <p className="text-[13px] text-[var(--app-accent)]">{run.error.split('\n')[0]}</p>
            ) : null}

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

            {run.status === 'ready' ? (
                <div className="flex flex-col gap-2">
                    <p className="text-[13px] text-[var(--app-hint)]">{t(run.scope === 'cli' ? 'deploy.confirmHintCli' : 'deploy.confirmHint')}</p>
                    <div className="flex gap-2">
                        <Button
                            type="button"
                            size="sm"
                            disabled={action.isPending}
                            onClick={() => action.mutate({ kind: 'confirm', runId: run.id, ...(run.error ? { force: true } : {}) })}
                        >
                            {run.error ? t('deploy.forceConfirm') : t('deploy.confirm')}
                        </Button>
                        <Button type="button" size="sm" variant="secondary" disabled={action.isPending} onClick={() => action.mutate({ kind: 'cancel', runId: run.id })}>
                            {t('deploy.cancel')}
                        </Button>
                    </div>
                    {action.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{errorText(action.error, t('deploy.actionError'))}</div> : null}
                </div>
            ) : run.status === 'failed' || run.status === 'rolled_back' ? (
                <div className="flex flex-col gap-2">
                    <div className="flex gap-2">
                        <Button type="button" size="sm" variant="secondary" disabled={action.isPending} onClick={() => action.mutate({ kind: 'dismiss', runId: run.id })}>
                            {t('deploy.dismiss')}
                        </Button>
                    </div>
                    {action.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{errorText(action.error, t('deploy.actionError'))}</div> : null}
                </div>
            ) : null}

            {hasDetails ? (
                <div>
                    <button
                        type="button"
                        onClick={() => setShowDetails((prev) => !prev)}
                        aria-expanded={showDetails}
                        className="pw-eyebrow inline-flex items-center gap-2 text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)]"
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
                                <pre className="whitespace-pre-wrap break-words text-xs text-[var(--app-hint)]">{run.error}</pre>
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
                                                        <span className="text-xs text-[var(--app-hint)]">{step.status === 'skipped' ? t('deploy.skipped') : duration(step.startedAt, step.endedAt)}</span>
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
            ) : null}
        </div>
    )
}

/** Admins: one-tap deploys of merged fixes (design §4, §6.2). Hidden on a hub without a deploy config. */
export function DeployRunList(props: { api: ApiClient | null; workspaceUserId: string | null }) {
    const { t } = useTranslation()
    const runs = useDeployRuns(props.api, props.workspaceUserId)
    const check = useDeployAction(props.api, props.workspaceUserId)
    const [openId, setOpenId] = useState<string | null>(null)
    const data = runs.data
    if (!data?.configured) return null
    const latest = data.runs[0]
    const shownId = openId ?? (latest && (latest.status === 'ready' || latest.status === 'checking' || latest.status === 'deploying' || latest.status === 'watching') ? latest.id : null)

    return (
        <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-3">
                <Button type="button" size="sm" variant="secondary" disabled={check.isPending} onClick={() => check.mutate({ kind: 'check' })}>
                    {t('deploy.check')}
                </Button>
                {data.paused ? <span className="text-[13px] text-[var(--app-accent)]">{t('deploy.paused')}</span> : null}
            </div>
            {check.isError ? <div role="alert" className="text-[13px] text-[var(--app-accent)]">{errorText(check.error, t('deploy.actionError'))}</div> : null}
            {data.runs.length === 0 ? (
                <div className="pw-ledger py-3 text-[13px] text-[var(--app-hint)]">{t('deploy.empty')}</div>
            ) : (
                <ul>
                    {data.runs.map((run, index) => {
                        const open = shownId === run.id
                        const tone = RUN_TONES[run.status]
                        const liveStep = activeStepOf(run)
                        const rowSubtitle = liveStep
                            ? `${liveStep.label}${liveStep.detail ? ` · ${liveStep.detail.split('\n')[0]}` : ''}`
                            : run.error && (run.status === 'failed' || run.status === 'rolled_back')
                                ? run.error.split('\n')[0]
                                : null
                        return (
                            <li key={run.id} className="pw-ledger" style={{ '--i': index } as CSSProperties}>
                                <button
                                    type="button"
                                    onClick={() => setOpenId(open ? '' : run.id)}
                                    aria-expanded={open}
                                    className="pw-row-fill flex min-h-12 w-full items-center gap-3 py-3 text-left"
                                >
                                    <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`} />
                                    <span className="min-w-0 flex-1">
                                        <span className="block truncate text-[15px] text-[var(--app-fg)]">
                                            {formatRunHeadline(run.pulls, t('deploy.noPulls'))}
                                        </span>
                                        {rowSubtitle ? (
                                            <span className="mt-0.5 block truncate text-xs text-[var(--app-hint)]">{rowSubtitle}</span>
                                        ) : null}
                                    </span>
                                    <span className="shrink-0 text-right text-xs">
                                        <span className={`block font-semibold ${tone.text}`}>{t(`deploy.status.${run.status}`)}</span>
                                        <span className="block text-[var(--app-hint)]" title={new Date(run.createdAt).toLocaleString()}>{formatRelativeTime(run.updatedAt, t)}</span>
                                    </span>
                                    <span className="pw-plus text-[var(--app-fg)]" data-open={open || undefined} aria-hidden="true" />
                                </button>
                                {open ? <RunDetail run={run} api={props.api} workspaceUserId={props.workspaceUserId} /> : null}
                            </li>
                        )
                    })}
                </ul>
            )}
        </div>
    )
}
