import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
    CREATABLE_AGENT_FLAVORS,
    getDefaultPermissionModeForFlavor,
    getFlavorLabel,
    getPermissionModeOptionsForFlavor,
    isPermissionModeAllowedForFlavor,
    type AgentFlavor,
    type PermissionMode
} from '@hapi/protocol'
import { readableError, type ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { AgentFlavorIcon } from '@/components/AgentFlavorIcon'
import { getClaudeNewSessionModelOptions } from '@/components/AssistantChat/claudeModelOptions'
import { MODEL_OPTIONS } from '@/components/NewSession/types'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle
} from '@/components/ui/dialog'
import { SelectControl } from '@/components/ui/select-control'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { queryKeys } from '@/lib/query-keys'
import { useToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'

type HandoffSourceSession = {
    id: string
    permissionMode?: PermissionMode
    metadata?: {
        path?: string | null
        host?: string | null
        machineId?: string | null
        flavor?: string | null
    } | null
}

type SessionHandoffDialogProps = {
    isOpen: boolean
    onClose: () => void
    session: HandoffSourceSession
    api: ApiClient | null
    onSuccess?: (newSessionId: string) => void | Promise<void>
}

function resolveInitialAgent(sourceFlavor: string | null | undefined): AgentFlavor {
    if (sourceFlavor && (CREATABLE_AGENT_FLAVORS as readonly string[]).includes(sourceFlavor)) {
        return sourceFlavor as AgentFlavor
    }
    return 'claude'
}

function resolveInitialPermissionMode(
    targetAgent: AgentFlavor,
    sourceFlavor: string | null | undefined,
    sourceMode: PermissionMode | undefined
): PermissionMode {
    if (sourceFlavor === targetAgent && sourceMode && isPermissionModeAllowedForFlavor(sourceMode, targetAgent)) {
        return sourceMode
    }
    return getDefaultPermissionModeForFlavor(targetAgent)
}

function resolveDefaultMachineId(
    session: HandoffSourceSession,
    onlineMachines: readonly Machine[]
): string {
    const sourceMachineId = session.metadata?.machineId?.trim()
    if (sourceMachineId && onlineMachines.some((machine) => machine.id === sourceMachineId)) {
        return sourceMachineId
    }
    const sourceHost = session.metadata?.host?.trim()
    if (sourceHost) {
        const byHost = onlineMachines.find((machine) => machine.metadata?.host === sourceHost)
        if (byHost) return byHost.id
    }
    return onlineMachines[0]?.id ?? ''
}

function formatDirectoryLabel(path: string | null | undefined): string | null {
    const trimmed = path?.trim()
    if (!trimmed) return null
    const parts = trimmed.split(/[\\/]/).filter(Boolean)
    return parts.at(-1) ?? trimmed
}

export function SessionHandoffDialog(props: SessionHandoffDialogProps) {
    const { t } = useTranslation()
    const toast = useToast()
    const queryClient = useQueryClient()
    const { isOpen, onClose, session, api, onSuccess } = props

    const sourceFlavor = session.metadata?.flavor ?? null
    const { machines } = useMachines(api, Boolean(api && isOpen))
    const machineLabels = useMachineLabels(machines)
    const onlineMachines = useMemo(
        () => machines.filter((machine) => machine.active),
        [machines]
    )

    const [agent, setAgent] = useState<AgentFlavor>(() => resolveInitialAgent(sourceFlavor))
    const [model, setModel] = useState<string>('auto')
    const [permissionMode, setPermissionMode] = useState<PermissionMode>(() =>
        resolveInitialPermissionMode(resolveInitialAgent(sourceFlavor), sourceFlavor, session.permissionMode)
    )
    const [machineId, setMachineId] = useState<string>('')
    const [instruction, setInstruction] = useState<string>('')
    const [includeToolSummary, setIncludeToolSummary] = useState<boolean>(true)
    const [includeScratchlist, setIncludeScratchlist] = useState<boolean>(true)
    const [isSubmitting, setIsSubmitting] = useState<boolean>(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        if (!isOpen) return
        const initialAgent = resolveInitialAgent(sourceFlavor)
        setAgent(initialAgent)
        setModel('auto')
        setPermissionMode(resolveInitialPermissionMode(initialAgent, sourceFlavor, session.permissionMode))
        setMachineId(resolveDefaultMachineId(session, onlineMachines))
        setInstruction('')
        setIncludeToolSummary(true)
        setIncludeScratchlist(true)
        setError(null)
    }, [isOpen, session.id, sourceFlavor])

    useEffect(() => {
        if (!isOpen) return
        if (machineId && onlineMachines.some((machine) => machine.id === machineId)) return
        const resolved = resolveDefaultMachineId(session, onlineMachines)
        if (resolved) setMachineId(resolved)
    }, [isOpen, machineId, onlineMachines, session])

    const claudeModels = useClaudeModels({
        api,
        machineId: machineId || null,
        enabled: isOpen && agent === 'claude' && Boolean(machineId)
    })
    const codexModelsState = useCodexModels({
        api,
        machineId: machineId || null,
        enabled: isOpen && agent === 'codex' && Boolean(machineId)
    })
    const agyModelsState = useAgyModels({
        api,
        machineId: machineId || null,
        enabled: isOpen && agent === 'agy' && Boolean(machineId)
    })

    const modelOptions = useMemo<Array<{ value: string; label: string; group?: string }>>(() => {
        if (agent === 'claude') {
            const dynamic = getClaudeNewSessionModelOptions(claudeModels, t('misc.modelOtherVersions'))
            if (dynamic && dynamic.length > 0) return dynamic
            return MODEL_OPTIONS.claude
        }
        if (agent === 'codex') {
            return [
                { value: 'auto', label: t('session.handoff.modelDefault') },
                ...codexModelsState.models.map((item) => ({
                    value: item.id,
                    label: item.displayName || item.id
                }))
            ]
        }
        if (agent === 'agy') {
            if (agyModelsState.availableModels.length > 0) {
                return [
                    { value: 'auto', label: t('session.handoff.modelDefault') },
                    ...agyModelsState.availableModels.map((item) => ({
                        value: item.modelId,
                        label: item.name || item.modelId
                    }))
                ]
            }
            return MODEL_OPTIONS.agy
        }
        return MODEL_OPTIONS[agent] ?? []
    }, [agent, agyModelsState.availableModels, claudeModels, codexModelsState.models, t])

    const modelsLoading = (agent === 'codex' && codexModelsState.isLoading)
        || (agent === 'agy' && agyModelsState.isLoading)

    const groupedModelOptions = useMemo(() => {
        return modelOptions.reduce<Record<string, typeof modelOptions>>((groups, option) => {
            const group = option.group ?? ''
            ;(groups[group] ??= []).push(option)
            return groups
        }, {})
    }, [modelOptions])

    const permissionOptions = getPermissionModeOptionsForFlavor(agent)
    const dirLabel = formatDirectoryLabel(session.metadata?.path)
    const sourceFlavorLabel = sourceFlavor ? getFlavorLabel(sourceFlavor) : null
    const canSubmit = Boolean(api && machineId && !isSubmitting)

    const handleSelectAgent = (nextAgent: AgentFlavor) => {
        setAgent(nextAgent)
        setModel('auto')
        if (!isPermissionModeAllowedForFlavor(permissionMode, nextAgent)) {
            setPermissionMode(resolveInitialPermissionMode(nextAgent, sourceFlavor, session.permissionMode))
        }
    }

    const handleSubmit = async () => {
        if (!api || !machineId || isSubmitting) return
        setError(null)
        setIsSubmitting(true)
        try {
            const trimmedInstruction = instruction.trim()
            const result = await api.handoffSession(session.id, {
                agent,
                ...(model && model !== 'auto' ? { model } : {}),
                ...(permissionOptions.length > 0 ? { permissionMode } : {}),
                ...(machineId ? { machineId } : {}),
                ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                includeToolSummary,
                includeScratchlist
            })
            void Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.sessions }),
                queryClient.invalidateQueries({ queryKey: queryKeys.tasks })
            ])
            const agentLabel = getFlavorLabel(agent)
            toast.addToast({
                title: t('session.handoff.toast.success.title'),
                body: result.truncated
                    ? t('session.handoff.toast.success.truncated', {
                        agent: agentLabel,
                        included: String(result.includedMessages),
                        total: String(result.totalMessages)
                    })
                    : t('session.handoff.toast.success.body', {
                        agent: agentLabel,
                        included: String(result.includedMessages)
                    }),
                sessionId: result.sessionId,
                url: `/sessions/${result.sessionId}`
            })
            onClose()
            await onSuccess?.(result.sessionId)
        } catch (err) {
            setError(readableError(err) || t('session.handoff.error.default'))
        } finally {
            setIsSubmitting(false)
        }
    }

    const labelClass = 'pw-eyebrow text-[var(--app-fg)]'
    const fieldClass = 'w-full min-w-0 rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent pb-[7px] pt-1.5 text-[15px] leading-[1.3] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none'

    return (
        <Dialog open={isOpen} onOpenChange={(open) => { if (!open && !isSubmitting) onClose() }}>
            <DialogContent className="max-w-lg max-h-[calc(100vh-2rem)] overflow-y-auto">
                <DialogHeader className="pr-0">
                    <DialogTitle className="min-h-6 px-10 text-center leading-6">
                        {t('session.handoff.title')}
                    </DialogTitle>
                    {sourceFlavorLabel || dirLabel ? (
                        <div className="mt-2 flex items-center justify-center gap-1.5 text-[13px] text-[var(--app-hint)]">
                            {sourceFlavor ? <AgentFlavorIcon flavor={sourceFlavor} className="h-3.5 w-3.5 shrink-0" /> : null}
                            {sourceFlavorLabel ? <span>{sourceFlavorLabel}</span> : null}
                            {sourceFlavorLabel && dirLabel ? <span aria-hidden="true">·</span> : null}
                            {dirLabel ? <span className="truncate font-mono text-xs">{dirLabel}</span> : null}
                        </div>
                    ) : null}
                </DialogHeader>

                <div className="mt-4 flex flex-col gap-5">
                    <div className="flex flex-col gap-2">
                        <span className={labelClass}>{t('session.handoff.agent')}</span>
                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('session.handoff.agent')}>
                            {CREATABLE_AGENT_FLAVORS.map((flavor) => {
                                const selected = agent === flavor
                                const isCurrent = sourceFlavor === flavor
                                return (
                                    <button
                                        key={flavor}
                                        type="button"
                                        role="radio"
                                        aria-checked={selected}
                                        disabled={isSubmitting}
                                        onClick={() => handleSelectAgent(flavor)}
                                        className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] font-semibold transition-colors duration-300 ${
                                            selected
                                                ? 'border-[var(--app-button)] bg-[var(--app-button)] text-[var(--app-button-text)]'
                                                : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                        }`}
                                    >
                                        <AgentFlavorIcon flavor={flavor} className="h-3.5 w-3.5 shrink-0" />
                                        <span>{getFlavorLabel(flavor)}</span>
                                        {isCurrent ? (
                                            <span className={`text-[11px] font-normal ${selected ? 'opacity-75' : 'text-[var(--app-hint)]'}`}>
                                                · {t('session.handoff.currentBadge')}
                                            </span>
                                        ) : null}
                                    </button>
                                )
                            })}
                        </div>
                    </div>

                    {modelOptions.length > 0 ? (
                        <div className="flex flex-col gap-1">
                            <label htmlFor="session-handoff-model" className={labelClass}>
                                {t('session.handoff.model')}
                            </label>
                            <SelectControl
                                id="session-handoff-model"
                                value={model}
                                onChange={(event) => setModel(event.target.value)}
                                disabled={isSubmitting || modelsLoading}
                                className={`${fieldClass} pr-6`}
                            >
                                {modelsLoading ? (
                                    <option value="auto">{t('session.handoff.modelLoading')}</option>
                                ) : (
                                    Object.entries(groupedModelOptions).map(([group, grouped]) => group ? (
                                        <optgroup key={group} label={group}>
                                            {grouped.map((option) => (
                                                <option key={option.value} value={option.value}>{option.label}</option>
                                            ))}
                                        </optgroup>
                                    ) : grouped.map((option) => (
                                        <option key={option.value} value={option.value}>{option.label}</option>
                                    )))
                                )}
                            </SelectControl>
                        </div>
                    ) : null}

                    {permissionOptions.length > 0 ? (
                        <div className="flex flex-col gap-2">
                            <span className={labelClass}>{t('session.handoff.permission')}</span>
                            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('session.handoff.permission')}>
                                {permissionOptions.map((option) => {
                                    const selected = permissionMode === option.mode
                                    return (
                                        <button
                                            key={option.mode}
                                            type="button"
                                            role="radio"
                                            aria-checked={selected}
                                            disabled={isSubmitting}
                                            onClick={() => setPermissionMode(option.mode)}
                                            className={`h-8 rounded-full border px-3 text-[13px] font-semibold transition-colors duration-300 ${
                                                selected
                                                    ? 'border-[var(--app-button)] bg-[var(--app-button)] text-[var(--app-button-text)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                            }`}
                                        >
                                            {option.label}
                                        </button>
                                    )
                                })}
                            </div>
                        </div>
                    ) : null}

                    {onlineMachines.length > 1 ? (
                        <div className="flex flex-col gap-1">
                            <label htmlFor="session-handoff-machine" className={labelClass}>
                                {t('session.handoff.machine')}
                            </label>
                            <SelectControl
                                id="session-handoff-machine"
                                value={machineId}
                                onChange={(event) => setMachineId(event.target.value)}
                                disabled={isSubmitting}
                                className={`${fieldClass} pr-6`}
                            >
                                {onlineMachines.map((machine) => (
                                    <option key={machine.id} value={machine.id}>
                                        {machineLabels[machine.id] || machine.metadata?.host || machine.id.slice(0, 8)}
                                    </option>
                                ))}
                            </SelectControl>
                        </div>
                    ) : null}

                    {onlineMachines.length === 0 ? (
                        <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                            {t('session.handoff.noOnlineMachine')}
                        </div>
                    ) : null}

                    <div className="flex flex-col gap-1">
                        <label htmlFor="session-handoff-instruction" className={labelClass}>
                            {t('session.handoff.instruction')}
                        </label>
                        <textarea
                            id="session-handoff-instruction"
                            rows={2}
                            value={instruction}
                            onChange={(event) => setInstruction(event.target.value)}
                            disabled={isSubmitting}
                            placeholder={t('session.handoff.instructionPlaceholder')}
                            className={`${fieldClass} resize-y`}
                        />
                    </div>

                    <div className="border-b border-[var(--app-border)]">
                        <label className="pw-row-fill flex cursor-pointer items-center gap-3 border-t border-[var(--app-border)] px-1 py-2.5 text-[14px]">
                            <input
                                type="checkbox"
                                checked={includeToolSummary}
                                onChange={(event) => setIncludeToolSummary(event.target.checked)}
                                disabled={isSubmitting}
                                className="h-4 w-4 shrink-0 accent-[var(--app-fg)]"
                            />
                            <span>{t('session.handoff.includeToolSummary')}</span>
                        </label>
                        <label className="pw-row-fill flex cursor-pointer items-center gap-3 border-t border-[var(--app-border)] px-1 py-2.5 text-[14px]">
                            <input
                                type="checkbox"
                                checked={includeScratchlist}
                                onChange={(event) => setIncludeScratchlist(event.target.checked)}
                                disabled={isSubmitting}
                                className="h-4 w-4 shrink-0 accent-[var(--app-fg)]"
                            />
                            <span>{t('session.handoff.includeScratchlist')}</span>
                        </label>
                    </div>
                </div>

                {error ? (
                    <div role="alert" className="mt-3 text-[13px] text-[var(--app-accent)]">
                        {error}
                    </div>
                ) : null}

                <div className="mt-4 flex justify-end gap-2">
                    <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
                        {t('button.cancel')}
                    </Button>
                    <Button type="button" onClick={() => void handleSubmit()} disabled={!canSubmit}>
                        {isSubmitting ? t('session.handoff.submitting') : t('session.handoff.submit')}
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    )
}
