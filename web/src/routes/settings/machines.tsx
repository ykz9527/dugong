import { useEffect, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MACHINE_DISPLAY_NAME_MAX_LENGTH } from '@hapi/protocol'
import type {
    MachineWorktreeCleanupResult,
    MachineWorktreeSkippedItem,
    MachineWorktreeSummary
} from '@hapi/protocol/apiTypes'
import { ApiError, type ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { Button } from '@/components/ui/button'
import { resolveIsAdmin } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { isImeComposing } from '@/lib/ime'
import { useTranslation } from '@/lib/use-translation'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useMachines } from '@/hooks/queries/useMachines'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { queryKeys } from '@/lib/query-keys'
import { SettingsPageContent, SettingsSection, settingsFieldClass, settingsRowClass } from '@/components/settings/SettingsPrimitives'

const BYTES_PER_GIB = 1024 * 1024 * 1024
const STALE_WORKTREE_MS = 7 * 24 * 60 * 60 * 1000

type SkippedFilter = 'all' | 'dirty' | 'unmerged' | 'stale'

type ChangedFilesState =
    | { status: 'loading' }
    | { status: 'ready'; lines: string[] }
    | { status: 'error' }

function formatGiB(bytes: number): string {
    const gib = bytes / BYTES_PER_GIB
    return gib >= 100 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`
}

function shortWorktreePath(path: string): string {
    const parts = path.split(/[\\/]+/).filter(Boolean)
    if (parts.length <= 2) return path
    return `…/${parts.slice(-2).join('/')}`
}

function isStaleWorktree(item: MachineWorktreeSkippedItem, now: number): boolean {
    return typeof item.updatedAt === 'number' && now - item.updatedAt >= STALE_WORKTREE_MS
}

function MachineRow(props: {
    api: ApiClient | null
    machine: Machine
    worktreeSummary?: MachineWorktreeSummary
}) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState('')
    const [error, setError] = useState<string | null>(null)
    const [archiveOnCleanup, setArchiveOnCleanup] = useState(true)
    const [cleanupNotice, setCleanupNotice] = useState<string | null>(null)
    const [skippedItems, setSkippedItems] = useState<MachineWorktreeSkippedItem[]>([])
    const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(() => new Set())
    const [filter, setFilter] = useState<SkippedFilter>('all')
    const [confirmingForce, setConfirmingForce] = useState(false)
    const [confirmingRowId, setConfirmingRowId] = useState<string | null>(null)
    const [openMenuId, setOpenMenuId] = useState<string | null>(null)
    const [busyCommitIds, setBusyCommitIds] = useState<Set<string>>(() => new Set())
    const [committedNoticeById, setCommittedNoticeById] = useState<Map<string, string | null>>(() => new Map())
    const [changedFilesById, setChangedFilesById] = useState<Map<string, ChangedFilesState>>(() => new Map())
    const savingRef = useRef(false)
    const panelRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        if (!openMenuId) return
        const handleOutside = (event: MouseEvent) => {
            if (!panelRef.current?.contains(event.target as Node)) {
                setOpenMenuId(null)
            }
        }
        document.addEventListener('mousedown', handleOutside)
        return () => document.removeEventListener('mousedown', handleOutside)
    }, [openMenuId])

    const label = getMachineTitle(props.machine)
    const host = props.machine.metadata?.host
    const platform = props.machine.metadata?.platform
    const subtitle = [host, platform].filter(Boolean).join(' · ')

    const health = props.machine.health
    const hasDisk = health?.diskFreeBytes !== undefined && health?.diskTotalBytes !== undefined
    const diskLow = hasDisk
        && (health.diskMinFreeBytes ?? 0) > 0
        && health.diskFreeBytes! < health.diskMinFreeBytes!
    const summary = props.worktreeSummary

    const renameMutation = useMutation({
        mutationFn: async (displayName: string) => {
            if (!props.api) {
                throw new Error('API unavailable')
            }
            await props.api.renameMachine(props.machine.id, displayName)
        },
        onSuccess: () => {
            setEditing(false)
            setError(null)
            void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
        },
        onError: () => setError(t('settings.machines.error')),
    })

    const refreshAfterCleanup = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.machineWorktrees })
        void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
        void queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
    }

    const formatCleanupSummary = (removed: number, archived: number, skipped: number): string => {
        if (removed === 0 && skipped === 0) return t('settings.machines.cleanupNone')
        if (archived > 0) {
            return skipped > 0
                ? t('settings.machines.cleanupSummaryArchived', { removed, archived, skipped })
                : t('settings.machines.cleanupSummaryArchivedAll', { removed, archived })
        }
        return t('settings.machines.cleanupSummary', { removed, skipped })
    }

    const cleanupMutation = useMutation({
        mutationFn: async (archive: boolean): Promise<MachineWorktreeCleanupResult> => {
            if (!props.api?.cleanupMachineWorktrees) {
                throw new Error('API unavailable')
            }
            const response = await props.api.cleanupMachineWorktrees(props.machine.id, {
                includeRecent: true,
                ...(archive ? { archive: true } : {})
            })
            return response.result
        },
        onSuccess: (result) => {
            setError(null)
            const removed = result.removed + result.prunedMissing
            const skipped = result.skippedDirty + result.skippedUnmerged
            setCleanupNotice(formatCleanupSummary(removed, result.archived ?? 0, skipped))
            setSkippedItems(result.skippedItems ?? [])
            setSelectedTaskIds(new Set())
            setFilter('all')
            setConfirmingForce(false)
            setConfirmingRowId(null)
            setOpenMenuId(null)
            setCommittedNoticeById(new Map())
            setChangedFilesById(new Map())
            refreshAfterCleanup()
        },
        onError: () => setError(t('settings.machines.cleanupError')),
    })

    const discardArchiveMutation = useMutation({
        mutationFn: async (taskIds: string[]): Promise<MachineWorktreeCleanupResult> => {
            if (!props.api?.cleanupMachineWorktrees) {
                throw new Error('API unavailable')
            }
            const response = await props.api.cleanupMachineWorktrees(props.machine.id, {
                includeRecent: true,
                taskIds,
                force: true,
                archive: true
            })
            return response.result
        },
        onSuccess: (result, taskIds) => {
            setError(null)
            const removed = result.removed + result.prunedMissing
            const remainingErrors = new Map(
                (result.skippedItems ?? []).map((item) => [item.taskId, item])
            )
            const attempted = new Set(taskIds)
            setSkippedItems((prev) =>
                prev.flatMap((item) => {
                    if (!attempted.has(item.taskId)) return [item]
                    const failed = remainingErrors.get(item.taskId)
                    return failed ? [failed] : []
                })
            )
            setSelectedTaskIds((prev) => {
                const next = new Set(prev)
                for (const id of attempted) next.delete(id)
                return next
            })
            setConfirmingForce(false)
            setConfirmingRowId(null)
            setOpenMenuId(null)
            const stillKept = result.skippedDirty + result.skippedUnmerged + result.errors
            setCleanupNotice(formatCleanupSummary(removed, result.archived ?? 0, stillKept))
            refreshAfterCleanup()
        },
        onError: () => setError(t('settings.machines.cleanupError')),
    })

    const archiveOnlyMutation = useMutation({
        mutationFn: async (taskIds: string[]): Promise<{ archived: string[]; failed: boolean }> => {
            if (!props.api?.archiveTask) {
                throw new Error('API unavailable')
            }
            const archived: string[] = []
            let failed = false
            for (const taskId of taskIds) {
                try {
                    await props.api.archiveTask(taskId, { keepWorktree: true, force: true, stopRun: true })
                    archived.push(taskId)
                } catch {
                    failed = true
                }
            }
            return { archived, failed }
        },
        onSuccess: ({ archived, failed }) => {
            setError(failed ? t('settings.machines.cleanupError') : null)
            setOpenMenuId(null)
            if (archived.length > 0) {
                const doneSet = new Set(archived)
                setSkippedItems((prev) =>
                    prev.map((item) => (doneSet.has(item.taskId) ? { ...item, archived: true } : item))
                )
                setCleanupNotice(t('settings.machines.archivedSummary', { count: archived.length }))
                refreshAfterCleanup()
            }
        },
        onError: () => setError(t('settings.machines.cleanupError')),
    })

    async function triggerCommitPush(items: MachineWorktreeSkippedItem[]) {
        if (!props.api?.finishTaskWorktree || items.length === 0) return
        setError(null)
        setConfirmingForce(false)
        setConfirmingRowId(null)
        setOpenMenuId(null)
        const ids = items.map((item) => item.taskId)
        setBusyCommitIds((prev) => new Set([...prev, ...ids]))
        let succeeded = 0
        let alreadyMerged = false
        let missing = false
        let failed = false
        try {
            for (const item of items) {
                const reason = item.reason === 'unmerged' ? 'unmerged' : 'dirty'
                try {
                    const res = await props.api.finishTaskWorktree(item.taskId, { reason })
                    succeeded += 1
                    setCommittedNoticeById((prev) => {
                        const next = new Map(prev)
                        next.set(item.taskId, res.sessionId ?? item.sessionId ?? null)
                        return next
                    })
                    setSelectedTaskIds((prev) => {
                        const next = new Set(prev)
                        next.delete(item.taskId)
                        return next
                    })
                } catch (err) {
                    const code = err instanceof ApiError
                        ? err.code
                        : (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
                            ? (err as { code: string }).code
                            : undefined)
                    if (code === 'worktree_already_merged') {
                        alreadyMerged = true
                        setSelectedTaskIds((prev) => {
                            const next = new Set(prev)
                            next.delete(item.taskId)
                            return next
                        })
                    } else if (code === 'worktree_missing') {
                        missing = true
                        setSelectedTaskIds((prev) => {
                            const next = new Set(prev)
                            next.delete(item.taskId)
                            return next
                        })
                    } else {
                        failed = true
                    }
                }
            }
            if (alreadyMerged) {
                setCleanupNotice(t('settings.machines.alreadyMergedNotice'))
            } else if (missing) {
                setCleanupNotice(t('settings.machines.worktreeMissingNotice'))
            }
            if (failed) {
                setError(t('settings.machines.cleanupError'))
            }
            if (succeeded > 0 || alreadyMerged || missing) {
                refreshAfterCleanup()
            }
        } finally {
            setBusyCommitIds((prev) => {
                const next = new Set(prev)
                for (const id of ids) next.delete(id)
                return next
            })
        }
    }

    async function toggleChangedFiles(item: MachineWorktreeSkippedItem) {
        setOpenMenuId(null)
        if (changedFilesById.has(item.taskId)) {
            setChangedFilesById((prev) => {
                const next = new Map(prev)
                next.delete(item.taskId)
                return next
            })
            return
        }
        if (!item.sessionId || !props.api?.getGitStatus) {
            setChangedFilesById((prev) => new Map(prev).set(item.taskId, { status: 'error' }))
            return
        }
        setChangedFilesById((prev) => new Map(prev).set(item.taskId, { status: 'loading' }))
        try {
            const response = await props.api.getGitStatus(item.sessionId)
            const lines = response.success && response.stdout
                ? response.stdout.split('\n').map((line) => line.trimEnd()).filter(Boolean)
                : []
            setChangedFilesById((prev) =>
                new Map(prev).set(item.taskId, response.success ? { status: 'ready', lines } : { status: 'error' })
            )
        } catch {
            setChangedFilesById((prev) => new Map(prev).set(item.taskId, { status: 'error' }))
        }
    }

    const now = Date.now()
    const dirtyCount = skippedItems.filter((item) => item.reason === 'dirty').length
    const unmergedCount = skippedItems.filter((item) => item.reason === 'unmerged').length
    const staleIds = skippedItems.filter((item) => isStaleWorktree(item, now)).map((item) => item.taskId)
    const activeFilter: SkippedFilter = filter !== 'all'
        && ((filter === 'dirty' && dirtyCount === 0)
            || (filter === 'unmerged' && unmergedCount === 0)
            || (filter === 'stale' && staleIds.length === 0))
        ? 'all'
        : filter
    const visibleItems = skippedItems.filter((item) => {
        if (activeFilter === 'dirty') return item.reason === 'dirty'
        if (activeFilter === 'unmerged') return item.reason === 'unmerged'
        if (activeFilter === 'stale') return isStaleWorktree(item, now)
        return true
    })

    const visibleIds = visibleItems.map((item) => item.taskId)
    const selectedVisibleItems = visibleItems.filter((item) => selectedTaskIds.has(item.taskId))
    const selectedVisibleIds = selectedVisibleItems.map((item) => item.taskId)
    const selectedCommitEligible = selectedVisibleItems.filter(
        (item) => (item.reason === 'dirty' || item.reason === 'unmerged') && !committedNoticeById.has(item.taskId) && !busyCommitIds.has(item.taskId)
    )
    const selectedUnarchivedIds = selectedVisibleItems.filter((item) => !item.archived).map((item) => item.taskId)
    const allSelected = visibleIds.length > 0 && selectedVisibleIds.length === visibleIds.length
    const isCleaning = cleanupMutation.isPending || discardArchiveMutation.isPending || archiveOnlyMutation.isPending

    function toggleSelectAll() {
        setConfirmingForce(false)
        setConfirmingRowId(null)
        if (allSelected) {
            setSelectedTaskIds((prev) => {
                const next = new Set(prev)
                for (const id of visibleIds) next.delete(id)
                return next
            })
        } else {
            setSelectedTaskIds((prev) => new Set([...prev, ...visibleIds]))
        }
    }

    function toggleSelectItem(taskId: string) {
        setConfirmingForce(false)
        setConfirmingRowId(null)
        setSelectedTaskIds((prev) => {
            const next = new Set(prev)
            if (next.has(taskId)) next.delete(taskId)
            else next.add(taskId)
            return next
        })
    }

    function selectAllStale() {
        setFilter('stale')
        setConfirmingForce(false)
        setConfirmingRowId(null)
        setSelectedTaskIds(new Set(staleIds))
    }

    function startEditing() {
        setDraft(props.machine.metadata?.displayName ?? '')
        setError(null)
        setEditing(true)
    }

    function save() {
        // Disabling the focused input on submit forces a blur, so `save` is
        // reached twice for a single Enter. A ref (not `isPending`, which is a
        // render-timing-dependent closure value) keeps that to one request.
        if (savingRef.current) {
            return
        }
        const next = draft.trim()
        if (next === (props.machine.metadata?.displayName ?? '')) {
            setEditing(false)
            return
        }
        savingRef.current = true
        renameMutation.mutate(next, {
            onSettled: () => {
                savingRef.current = false
            },
        })
    }

    return (
        <div className={settingsRowClass}>
            <div className="flex min-h-9 items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                    {editing ? (
                        <input
                            autoFocus
                            value={draft}
                            maxLength={MACHINE_DISPLAY_NAME_MAX_LENGTH}
                            disabled={renameMutation.isPending}
                            placeholder={host ?? t('settings.machines.namePlaceholder')}
                            aria-label={t('settings.machines.rename', { name: label })}
                            onChange={(event) => setDraft(event.target.value)}
                            onBlur={save}
                            onKeyDown={(event) => {
                                if (isImeComposing(event)) return
                                if (event.key === 'Enter') {
                                    event.preventDefault()
                                    save()
                                } else if (event.key === 'Escape') {
                                    event.preventDefault()
                                    setEditing(false)
                                    setError(null)
                                }
                            }}
                            className={settingsFieldClass}
                        />
                    ) : (
                        <button
                            type="button"
                            onClick={startEditing}
                            aria-label={t('settings.machines.rename', { name: label })}
                            className="block max-w-full truncate text-left text-[15px] text-[var(--app-fg)] decoration-1 underline-offset-4 hover:underline"
                        >
                            {label}
                        </button>
                    )}
                    {subtitle ? (
                        <div className="mt-0.5 truncate text-[13px] leading-snug text-[var(--app-hint)]">{subtitle}</div>
                    ) : null}
                    {hasDisk ? (
                        <div
                            className={`mt-1 text-[12px] leading-snug tabular-nums ${
                                diskLow ? 'font-medium text-[var(--app-accent)]' : 'text-[var(--app-hint)]'
                            }`}
                        >
                            {diskLow
                                ? t('settings.machines.diskLow', {
                                    free: formatGiB(health.diskFreeBytes!),
                                    total: formatGiB(health.diskTotalBytes!),
                                    min: formatGiB(health.diskMinFreeBytes!)
                                })
                                : t('settings.machines.disk', {
                                    free: formatGiB(health.diskFreeBytes!),
                                    total: formatGiB(health.diskTotalBytes!)
                                })}
                            {health.diskPath ? ` (${health.diskPath})` : ''}
                        </div>
                    ) : null}
                    {summary && summary.totalWorktrees > 0 ? (
                        <div className="mt-0.5 text-[12px] leading-snug tabular-nums text-[var(--app-hint)]">
                            {summary.reclaimableCount > 0
                                ? t('settings.machines.worktrees', {
                                    total: summary.totalWorktrees,
                                    reclaimable: summary.reclaimableCount
                                })
                                : t('settings.machines.worktreesClean', {
                                    total: summary.totalWorktrees
                                })}
                        </div>
                    ) : null}
                </div>
                {summary && summary.reclaimableCount > 0 && props.api?.cleanupMachineWorktrees ? (
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2.5">
                        <label className="flex cursor-pointer items-center gap-1.5 text-[12.5px] text-[var(--app-fg)]">
                            <input
                                type="checkbox"
                                checked={archiveOnCleanup}
                                disabled={isCleaning}
                                onChange={(event) => setArchiveOnCleanup(event.target.checked)}
                                className="h-3.5 w-3.5 cursor-pointer accent-[var(--app-fg)]"
                            />
                            <span>{t('settings.machines.archiveOnCleanup')}</span>
                        </label>
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isCleaning}
                            onClick={() => cleanupMutation.mutate(archiveOnCleanup)}
                            className="shrink-0"
                        >
                            {isCleaning
                                ? t('settings.machines.cleaning')
                                : archiveOnCleanup
                                    ? t('settings.machines.cleanupAndArchive')
                                    : t('settings.machines.cleanup')}
                        </Button>
                    </div>
                ) : null}
            </div>
            {cleanupNotice ? (
                <div className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">{cleanupNotice}</div>
            ) : null}
            {skippedItems.length > 0 ? (
                <div
                    ref={panelRef}
                    data-testid="machine-skipped-worktrees"
                    className="mt-3 border border-[var(--app-border)] bg-[var(--app-bg)] p-3"
                >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-[var(--app-fg)]">
                            <input
                                type="checkbox"
                                checked={allSelected}
                                disabled={isCleaning || visibleIds.length === 0}
                                onChange={toggleSelectAll}
                                className="h-3.5 w-3.5 accent-[var(--app-fg)]"
                            />
                            <span>{t('settings.machines.selectAll', { count: visibleIds.length })}</span>
                        </label>
                        <button
                            type="button"
                            onClick={() => {
                                setSkippedItems([])
                                setSelectedTaskIds(new Set())
                                setConfirmingForce(false)
                                setConfirmingRowId(null)
                                setOpenMenuId(null)
                            }}
                            className="cursor-pointer text-[12px] text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {t('settings.machines.hideSkipped')}
                        </button>
                    </div>
                    <p className="mt-1 text-[12px] leading-relaxed text-[var(--app-hint)]">
                        {t('settings.machines.skippedHint')}
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5" role="group" aria-label="Worktree filter">
                        {(
                            [
                                { id: 'all', count: skippedItems.length, label: t('settings.machines.filterAll', { count: skippedItems.length }) },
                                { id: 'dirty', count: dirtyCount, label: t('settings.machines.filterDirty', { count: dirtyCount }) },
                                { id: 'unmerged', count: unmergedCount, label: t('settings.machines.filterUnmerged', { count: unmergedCount }) },
                                { id: 'stale', count: staleIds.length, label: t('settings.machines.filterStale', { count: staleIds.length }) }
                            ] as const
                        ).map((tab) => {
                            const active = activeFilter === tab.id
                            const empty = tab.id !== 'all' && tab.count === 0
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    aria-pressed={active}
                                    disabled={empty}
                                    onClick={() => {
                                        setFilter(tab.id)
                                        setConfirmingForce(false)
                                    }}
                                    className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11.5px] font-semibold transition-colors disabled:cursor-default disabled:opacity-40 ${
                                        active
                                            ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                            : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                    }`}
                                >
                                    {tab.label}
                                </button>
                            )
                        })}
                        {staleIds.length > 0 ? (
                            <button
                                type="button"
                                disabled={isCleaning}
                                onClick={selectAllStale}
                                className="ml-auto cursor-pointer text-[12px] text-[var(--app-hint)] underline-offset-4 hover:text-[var(--app-fg)] hover:underline disabled:opacity-40"
                            >
                                {t('settings.machines.selectStale', { count: staleIds.length })}
                            </button>
                        ) : null}
                    </div>
                    <div className="mt-2.5 flex flex-col border-t border-[var(--app-border)]">
                        {visibleItems.map((item) => {
                            const checked = selectedTaskIds.has(item.taskId)
                            const committing = busyCommitIds.has(item.taskId)
                            const committedSessionId = committedNoticeById.get(item.taskId)
                            const hasCommitted = committedNoticeById.has(item.taskId)
                            const isConfirmingRow = confirmingRowId === item.taskId
                            const isMenuOpen = openMenuId === item.taskId
                            const filesState = changedFilesById.get(item.taskId)
                            const canCommit = (item.reason === 'dirty' || item.reason === 'unmerged')
                                && Boolean(props.api?.finishTaskWorktree)
                                && !hasCommitted
                            const primaryCommitLabel = item.reason === 'unmerged'
                                ? t('settings.machines.pushPr')
                                : t('settings.machines.commitPush')
                            const hasOverflowMenu = Boolean(
                                (item.sessionId && props.api?.getGitStatus)
                                || (!item.archived && props.api?.archiveTask)
                                || item.sessionId
                            )
                            const branchLabel = item.detached
                                ? (item.headSha
                                    ? t('settings.machines.detachedHeadSha', { sha: item.headSha.slice(0, 7) })
                                    : t('settings.machines.detachedHead'))
                                : item.branch
                            const unmergedDetail = item.reason === 'unmerged' && item.mergedPull
                                ? item.detached
                                    ? t('settings.machines.unmergedAfterMergedPrDetached', {
                                        number: item.mergedPull.number,
                                        mergedBranch: item.mergedPull.headBranch
                                    })
                                    : item.branch && item.branch !== item.mergedPull.headBranch
                                        ? t('settings.machines.unmergedAfterMergedPrOtherBranch', {
                                            number: item.mergedPull.number,
                                            mergedBranch: item.mergedPull.headBranch,
                                            branch: item.branch
                                        })
                                        : item.branch
                                            ? t('settings.machines.unmergedAfterMergedPrSameBranch', {
                                                number: item.mergedPull.number,
                                                mergedBranch: item.mergedPull.headBranch,
                                                branch: item.branch
                                            })
                                            : null
                                : null
                            const reasonBadgeLabel = item.reason === 'dirty'
                                ? t('settings.machines.reasonDirty', { count: item.changedFiles ?? 1 })
                                : item.reason === 'unmerged'
                                    ? item.detached
                                        ? t('settings.machines.reasonDetachedUnmerged')
                                        : item.mergedPull && item.branch && item.branch !== item.mergedPull.headBranch
                                            ? t('settings.machines.reasonOtherBranchUnmerged')
                                            : t('settings.machines.reasonUnmerged')
                                    : t('settings.machines.reasonError')

                            return (
                                <div
                                    key={item.taskId}
                                    data-skipped-task-id={item.taskId}
                                    className="flex flex-col gap-2 border-b border-[var(--app-border)] py-2.5 last:border-b-0"
                                >
                                    <div className="flex flex-wrap items-start justify-between gap-2.5">
                                        <div className="flex min-w-0 flex-1 items-start gap-2">
                                            <input
                                                type="checkbox"
                                                aria-label={item.title}
                                                checked={checked}
                                                disabled={isCleaning || committing}
                                                onChange={() => toggleSelectItem(item.taskId)}
                                                className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--app-fg)]"
                                            />
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                                    {item.sessionId ? (
                                                        <Link
                                                            to="/sessions/$sessionId"
                                                            params={{ sessionId: item.sessionId }}
                                                            className="truncate text-[13px] font-medium text-[var(--app-fg)] underline-offset-4 hover:underline"
                                                        >
                                                            {item.title}
                                                        </Link>
                                                    ) : (
                                                        <span className="truncate text-[13px] font-medium text-[var(--app-fg)]">
                                                            {item.title}
                                                        </span>
                                                    )}
                                                    {typeof item.updatedAt === 'number' ? (
                                                        <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                                                            {formatRelativeTime(item.updatedAt, t)}
                                                        </span>
                                                    ) : null}
                                                    {item.archived ? (
                                                        <span className="shrink-0 text-[11px] text-[var(--app-hint)]">
                                                            · {t('settings.machines.archivedTag')}
                                                        </span>
                                                    ) : null}
                                                </div>
                                                <span
                                                    className="mt-0.5 block truncate font-mono text-[11.5px] text-[var(--app-hint)]"
                                                    title={item.worktreePath}
                                                >
                                                    {branchLabel ? `${branchLabel} · ` : ''}
                                                    {shortWorktreePath(item.worktreePath)}
                                                </span>
                                                {unmergedDetail ? (
                                                    <span className="mt-0.5 block text-[11.5px] text-[var(--app-hint)]">
                                                        {unmergedDetail}
                                                    </span>
                                                ) : null}
                                                {item.reason === 'error' && item.message ? (
                                                    <span className="mt-0.5 block text-[11.5px] text-[var(--app-accent)]">
                                                        {item.message}
                                                    </span>
                                                ) : null}
                                                {committing ? (
                                                    <span className="mt-1 inline-flex items-center gap-1.5 text-[12px] text-[var(--app-fg)]">
                                                        <span aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--app-fg)] animate-pulse" />
                                                        {t('settings.machines.committing')}
                                                    </span>
                                                ) : hasCommitted ? (
                                                    <span className="mt-1 inline-flex items-center gap-2 text-[12px] text-[var(--app-fg)]">
                                                        <span>{t('settings.machines.committedNotice')}</span>
                                                        {committedSessionId ? (
                                                            <Link
                                                                to="/sessions/$sessionId"
                                                                params={{ sessionId: committedSessionId }}
                                                                className="pw-underline text-[var(--app-fg)]"
                                                            >
                                                                {t('settings.machines.openSession')}
                                                            </Link>
                                                        ) : null}
                                                    </span>
                                                ) : null}
                                            </div>
                                        </div>

                                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                            {isConfirmingRow ? (
                                                <>
                                                    <button
                                                        type="button"
                                                        disabled={isCleaning}
                                                        onClick={() => discardArchiveMutation.mutate([item.taskId])}
                                                        className="cursor-pointer whitespace-nowrap rounded-full bg-[var(--app-accent)] px-2.5 py-0.5 text-[11.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                                    >
                                                        {t('settings.machines.confirmDiscardOne')}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={isCleaning}
                                                        onClick={() => setConfirmingRowId(null)}
                                                        className="cursor-pointer px-1.5 py-0.5 text-[11.5px] text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                                    >
                                                        {t('common.cancel')}
                                                    </button>
                                                </>
                                            ) : (
                                                <>
                                                    <span
                                                        className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                                            item.reason === 'dirty' || item.reason === 'error'
                                                                ? 'border border-[var(--app-accent)] text-[var(--app-accent)]'
                                                                : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                                                        }`}
                                                    >
                                                        {reasonBadgeLabel}
                                                    </span>
                                                    {canCommit ? (
                                                        <button
                                                            type="button"
                                                            disabled={isCleaning || committing}
                                                            onClick={() => void triggerCommitPush([item])}
                                                            className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--app-bg)] transition-colors hover:border-[var(--app-accent)] hover:bg-[var(--app-accent)] hover:text-white disabled:opacity-40"
                                                        >
                                                            {primaryCommitLabel}
                                                        </button>
                                                    ) : null}
                                                    <button
                                                        type="button"
                                                        disabled={isCleaning || committing}
                                                        onClick={() => {
                                                            setConfirmingForce(false)
                                                            setOpenMenuId(null)
                                                            setConfirmingRowId(item.taskId)
                                                        }}
                                                        className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-accent)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--app-accent)] transition-colors hover:bg-[var(--app-accent)] hover:text-white disabled:opacity-40"
                                                    >
                                                        {t('settings.machines.discardArchive')}
                                                    </button>
                                                    {hasOverflowMenu ? (
                                                        <div className="relative inline-flex">
                                                            <button
                                                                type="button"
                                                                aria-label={t('settings.machines.moreActions')}
                                                                aria-expanded={isMenuOpen}
                                                                disabled={isCleaning || committing}
                                                                onClick={() => setOpenMenuId(isMenuOpen ? null : item.taskId)}
                                                                className="cursor-pointer rounded-full border border-[var(--app-border)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)] disabled:opacity-40"
                                                            >
                                                                ⋯
                                                            </button>
                                                            {isMenuOpen ? (
                                                                <div className="pw-pop absolute right-0 top-[calc(100%+4px)] z-20 flex min-w-[168px] flex-col border border-[var(--app-rule)] bg-[var(--app-bg)] py-1">
                                                                    {item.sessionId && props.api?.getGitStatus ? (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => void toggleChangedFiles(item)}
                                                                            className="cursor-pointer px-3 py-1.5 text-left text-[12px] text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]"
                                                                        >
                                                                            {filesState ? t('settings.machines.hideChanges') : t('settings.machines.viewChanges')}
                                                                        </button>
                                                                    ) : null}
                                                                    {!item.archived && props.api?.archiveTask ? (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => archiveOnlyMutation.mutate([item.taskId])}
                                                                            className="cursor-pointer px-3 py-1.5 text-left text-[12px] text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]"
                                                                        >
                                                                            {t('settings.machines.archiveOnly')}
                                                                        </button>
                                                                    ) : null}
                                                                    {item.sessionId ? (
                                                                        <Link
                                                                            to="/sessions/$sessionId"
                                                                            params={{ sessionId: item.sessionId }}
                                                                            onClick={() => setOpenMenuId(null)}
                                                                            className="px-3 py-1.5 text-left text-[12px] text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]"
                                                                        >
                                                                            {t('settings.machines.openSession')}
                                                                        </Link>
                                                                    ) : null}
                                                                </div>
                                                            ) : null}
                                                        </div>
                                                    ) : null}
                                                </>
                                            )}
                                        </div>
                                    </div>

                                    {filesState ? (
                                        <div className="ml-5 border-l border-[var(--app-rule)] pl-3 font-mono text-[11.5px] text-[var(--app-hint)]">
                                            {filesState.status === 'loading' ? (
                                                <span>{t('settings.machines.loadingChanges')}</span>
                                            ) : filesState.status === 'error' ? (
                                                <span>{t('settings.machines.changesUnavailable')}</span>
                                            ) : filesState.lines.length === 0 ? (
                                                <span>{unmergedDetail ?? reasonBadgeLabel}</span>
                                            ) : (
                                                <ul className="flex flex-col gap-0.5">
                                                    {filesState.lines.slice(0, 20).map((line, index) => (
                                                        <li key={`${index}-${line}`} className="truncate">{line}</li>
                                                    ))}
                                                </ul>
                                            )}
                                        </div>
                                    ) : null}
                                </div>
                            )
                        })}
                    </div>
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 pt-1">
                        {confirmingForce ? (
                            <>
                                <span className="min-w-0 flex-1 text-[12px] text-[var(--app-accent)]">
                                    {t('settings.machines.forceConfirmPrompt')}
                                </span>
                                <div className="flex shrink-0 items-center gap-2">
                                    <button
                                        type="button"
                                        disabled={isCleaning || selectedVisibleIds.length === 0}
                                        onClick={() => discardArchiveMutation.mutate(selectedVisibleIds)}
                                        className="cursor-pointer whitespace-nowrap rounded-full bg-[var(--app-accent)] px-3 py-1 text-[12px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        {t('settings.machines.forceConfirmAction', { count: selectedVisibleIds.length })}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={isCleaning}
                                        onClick={() => setConfirmingForce(false)}
                                        className="cursor-pointer px-2 py-1 text-[12px] text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                    >
                                        {t('common.cancel')}
                                    </button>
                                </div>
                            </>
                        ) : (
                            <div className="flex flex-wrap items-center gap-2">
                                {props.api?.finishTaskWorktree ? (
                                    <button
                                        type="button"
                                        disabled={isCleaning || selectedCommitEligible.length === 0}
                                        onClick={() => void triggerCommitPush(selectedCommitEligible)}
                                        className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-3 py-1 text-[12px] font-semibold text-[var(--app-bg)] transition-colors hover:border-[var(--app-accent)] hover:bg-[var(--app-accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        {t('settings.machines.batchCommit', { count: selectedCommitEligible.length })}
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    disabled={isCleaning || selectedVisibleIds.length === 0}
                                    onClick={() => {
                                        setConfirmingRowId(null)
                                        setConfirmingForce(true)
                                    }}
                                    className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-accent)] px-3 py-1 text-[12px] font-semibold text-[var(--app-accent)] transition-colors hover:bg-[var(--app-accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                    {t('settings.machines.forceRemove', { count: selectedVisibleIds.length })}
                                </button>
                                {props.api?.archiveTask ? (
                                    <button
                                        type="button"
                                        disabled={isCleaning || selectedUnarchivedIds.length === 0}
                                        onClick={() => archiveOnlyMutation.mutate(selectedUnarchivedIds)}
                                        className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-fg)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        {t('settings.machines.batchArchive', { count: selectedUnarchivedIds.length })}
                                    </button>
                                ) : null}
                            </div>
                        )}
                    </div>
                </div>
            ) : null}
            {error ? <div role="alert" className="mt-1 text-[13px] text-[var(--app-accent)]">{error}</div> : null}
        </div>
    )
}

export default function SettingsMachinesPage() {
    const { t } = useTranslation()
    const { api, token, isAdmin: ctxIsAdmin } = useAppContext()
    const isAdmin = resolveIsAdmin(ctxIsAdmin, token)
    const { machines } = useMachines(api, true)
    const { data: worktreesData } = useQuery({
        queryKey: queryKeys.machineWorktrees,
        queryFn: () => api!.getMachineWorktrees(),
        enabled: Boolean(api?.getMachineWorktrees) && isAdmin && machines.length > 0,
        staleTime: 30_000,
    })

    const summaryByMachine = new Map<string, MachineWorktreeSummary>(
        (worktreesData?.summaries ?? []).map((entry) => [entry.machineId, entry])
    )

    return (
        <SettingsPageContent>
            <SettingsSection title={t('settings.machines.section')} description={t('settings.machines.description')}>
                {machines.length === 0 ? (
                    <div className={`text-[15px] text-[var(--app-hint)] ${settingsRowClass}`}>{t('settings.machines.empty')}</div>
                ) : (
                    machines.map((machine) => (
                        <MachineRow
                            key={machine.id}
                            api={api}
                            machine={machine}
                            worktreeSummary={summaryByMachine.get(machine.id)}
                        />
                    ))
                )}
            </SettingsSection>
        </SettingsPageContent>
    )
}
