import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MACHINE_DISPLAY_NAME_MAX_LENGTH } from '@hapi/protocol'
import type {
    MachineWorktreeCleanupResult,
    MachineWorktreeSkippedItem,
    MachineWorktreeSummary
} from '@hapi/protocol/apiTypes'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { Button } from '@/components/ui/button'
import { useAppContext } from '@/lib/app-context'
import { useTranslation } from '@/lib/use-translation'
import { useMachines } from '@/hooks/queries/useMachines'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { queryKeys } from '@/lib/query-keys'
import { SettingsPageContent, SettingsSection, settingsFieldClass, settingsRowClass } from '@/components/settings/SettingsPrimitives'

const BYTES_PER_GIB = 1024 * 1024 * 1024

function formatGiB(bytes: number): string {
    const gib = bytes / BYTES_PER_GIB
    return gib >= 100 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`
}

function shortWorktreePath(path: string): string {
    const parts = path.split(/[\\/]+/).filter(Boolean)
    if (parts.length <= 2) return path
    return `…/${parts.slice(-2).join('/')}`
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
    const [cleanupNotice, setCleanupNotice] = useState<string | null>(null)
    const [skippedItems, setSkippedItems] = useState<MachineWorktreeSkippedItem[]>([])
    const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(() => new Set())
    const [confirmingForce, setConfirmingForce] = useState(false)
    const savingRef = useRef(false)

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

    const cleanupMutation = useMutation({
        mutationFn: async (): Promise<MachineWorktreeCleanupResult> => {
            if (!props.api?.cleanupMachineWorktrees) {
                throw new Error('API unavailable')
            }
            const response = await props.api.cleanupMachineWorktrees(props.machine.id, { includeRecent: true })
            return response.result
        },
        onSuccess: (result) => {
            setError(null)
            const removed = result.removed + result.prunedMissing
            const skipped = result.skippedDirty + result.skippedUnmerged
            setCleanupNotice(
                removed === 0 && skipped === 0
                    ? t('settings.machines.cleanupNone')
                    : t('settings.machines.cleanupSummary', { removed, skipped })
            )
            setSkippedItems(result.skippedItems ?? [])
            setSelectedTaskIds(new Set())
            setConfirmingForce(false)
            refreshAfterCleanup()
        },
        onError: () => setError(t('settings.machines.cleanupError')),
    })

    const forceCleanupMutation = useMutation({
        mutationFn: async (taskIds: string[]): Promise<MachineWorktreeCleanupResult> => {
            if (!props.api?.cleanupMachineWorktrees) {
                throw new Error('API unavailable')
            }
            const response = await props.api.cleanupMachineWorktrees(props.machine.id, {
                includeRecent: true,
                taskIds,
                force: true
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
            setSelectedTaskIds(new Set())
            setConfirmingForce(false)
            const stillKept = result.skippedDirty + result.skippedUnmerged + result.errors
            setCleanupNotice(
                removed === 0 && stillKept === 0
                    ? t('settings.machines.cleanupNone')
                    : t('settings.machines.cleanupSummary', { removed, skipped: stillKept })
            )
            refreshAfterCleanup()
        },
        onError: () => setError(t('settings.machines.cleanupError')),
    })

    const selectableIds = skippedItems.map((item) => item.taskId)
    const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedTaskIds.has(id))
    const selectedCount = selectedTaskIds.size
    const isCleaning = cleanupMutation.isPending || forceCleanupMutation.isPending

    function toggleSelectAll() {
        setConfirmingForce(false)
        if (allSelected) {
            setSelectedTaskIds(new Set())
        } else {
            setSelectedTaskIds(new Set(selectableIds))
        }
    }

    function toggleSelectItem(taskId: string) {
        setConfirmingForce(false)
        setSelectedTaskIds((prev) => {
            const next = new Set(prev)
            if (next.has(taskId)) next.delete(taskId)
            else next.add(taskId)
            return next
        })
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
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isCleaning}
                        onClick={() => cleanupMutation.mutate()}
                        className="shrink-0"
                    >
                        {isCleaning ? t('settings.machines.cleaning') : t('settings.machines.cleanup')}
                    </Button>
                ) : null}
            </div>
            {cleanupNotice ? (
                <div className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">{cleanupNotice}</div>
            ) : null}
            {skippedItems.length > 0 ? (
                <div
                    data-testid="machine-skipped-worktrees"
                    className="mt-3 border border-[var(--app-border)] bg-[var(--app-bg)] p-3"
                >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-[var(--app-fg)]">
                            <input
                                type="checkbox"
                                checked={allSelected}
                                disabled={isCleaning}
                                onChange={toggleSelectAll}
                                className="h-3.5 w-3.5 accent-[var(--app-fg)]"
                            />
                            <span>{t('settings.machines.selectAll', { count: skippedItems.length })}</span>
                        </label>
                        <button
                            type="button"
                            onClick={() => {
                                setSkippedItems([])
                                setSelectedTaskIds(new Set())
                                setConfirmingForce(false)
                            }}
                            className="cursor-pointer text-[12px] text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                        >
                            {t('settings.machines.hideSkipped')}
                        </button>
                    </div>
                    <p className="mt-1 text-[12px] leading-relaxed text-[var(--app-hint)]">
                        {t('settings.machines.skippedHint')}
                    </p>
                    <div className="mt-2.5 flex flex-col border-t border-[var(--app-border)]">
                        {skippedItems.map((item) => {
                            const checked = selectedTaskIds.has(item.taskId)
                            return (
                                <label
                                    key={item.taskId}
                                    className="flex cursor-pointer items-start justify-between gap-3 border-b border-[var(--app-border)] py-2 last:border-b-0"
                                >
                                    <span className="flex min-w-0 flex-1 items-start gap-2">
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            disabled={isCleaning}
                                            onChange={() => toggleSelectItem(item.taskId)}
                                            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--app-fg)]"
                                        />
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-[13px] font-medium text-[var(--app-fg)]">
                                                {item.title}
                                            </span>
                                            <span
                                                className="mt-0.5 block truncate font-mono text-[11.5px] text-[var(--app-hint)]"
                                                title={item.worktreePath}
                                            >
                                                {item.branch ? `${item.branch} · ` : ''}
                                                {shortWorktreePath(item.worktreePath)}
                                            </span>
                                            {item.reason === 'error' && item.message ? (
                                                <span className="mt-0.5 block text-[11.5px] text-[var(--app-accent)]">
                                                    {item.message}
                                                </span>
                                            ) : null}
                                        </span>
                                    </span>
                                    <span
                                        className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                            item.reason === 'dirty' || item.reason === 'error'
                                                ? 'border border-[var(--app-accent)] text-[var(--app-accent)]'
                                                : 'bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'
                                        }`}
                                    >
                                        {item.reason === 'dirty'
                                            ? t('settings.machines.reasonDirty', { count: item.changedFiles ?? 1 })
                                            : item.reason === 'unmerged'
                                                ? t('settings.machines.reasonUnmerged')
                                                : t('settings.machines.reasonError')}
                                    </span>
                                </label>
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
                                        disabled={isCleaning || selectedCount === 0}
                                        onClick={() => forceCleanupMutation.mutate(Array.from(selectedTaskIds))}
                                        className="cursor-pointer whitespace-nowrap rounded-full bg-[var(--app-accent)] px-3 py-1 text-[12px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        {t('settings.machines.forceConfirmAction', { count: selectedCount })}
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
                            <button
                                type="button"
                                disabled={isCleaning || selectedCount === 0}
                                onClick={() => setConfirmingForce(true)}
                                className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-accent)] px-3 py-1 text-[12px] font-semibold text-[var(--app-accent)] transition-colors hover:bg-[var(--app-accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                            >
                                {t('settings.machines.forceRemove', { count: selectedCount })}
                            </button>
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
    const { api } = useAppContext()
    const { machines } = useMachines(api, true)
    const { data: worktreesData } = useQuery({
        queryKey: queryKeys.machineWorktrees,
        queryFn: () => api!.getMachineWorktrees(),
        enabled: Boolean(api?.getMachineWorktrees) && machines.length > 0,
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
