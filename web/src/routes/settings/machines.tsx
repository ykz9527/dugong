import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MACHINE_DISPLAY_NAME_MAX_LENGTH } from '@hapi/protocol'
import type { MachineWorktreeCleanupResult, MachineWorktreeSummary } from '@hapi/protocol/apiTypes'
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
            void queryClient.invalidateQueries({ queryKey: queryKeys.machineWorktrees })
            void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
            void queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
        },
        onError: () => setError(t('settings.machines.cleanupError')),
    })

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
                        disabled={cleanupMutation.isPending}
                        onClick={() => cleanupMutation.mutate()}
                        className="shrink-0"
                    >
                        {cleanupMutation.isPending ? t('settings.machines.cleaning') : t('settings.machines.cleanup')}
                    </Button>
                ) : null}
            </div>
            {cleanupNotice ? (
                <div className="mt-1 text-[12px] tabular-nums text-[var(--app-hint)]">{cleanupNotice}</div>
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
