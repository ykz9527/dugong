import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
    CORRECTION_TARGETS,
    type ApplyCorrectionResponse,
    type CorrectionSkillOption,
    type CorrectionSkillRepoOption,
    type CorrectionSuggestion,
    type CorrectionTarget
} from '@hapi/protocol'
import { readableError, type ApiClient } from '@/api/client'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle
} from '@/components/ui/dialog'
import { Spinner } from '@/components/Spinner'
import { useMachines } from '@/hooks/queries/useMachines'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'
import type { FueStatus } from '@/lib/use-fue'

export type MarkCorrectionRequest = {
    text: string
    messageSeq?: number | null
    messageId?: string
    /** When true (e.g. "Promote to rule" from an auto-saved memory), pre-select a durable rule tier instead of memory. */
    preferRuleUpgrade?: boolean
}

function initialSingleLine(text: string, max: number): string {
    const first = text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? text
    const collapsed = first.replace(/\s+/g, ' ').trim()
    return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1).trimEnd()}…`
}

function basenameOfPath(path: string): string {
    const trimmed = path.replace(/\/+$/, '')
    const parts = trimmed.split('/')
    return parts[parts.length - 1] || trimmed
}

function encodeSkillDestination(skillRepoId?: string | null, skillName?: string | null): string {
    if (!skillRepoId) return ''
    return skillName ? `skill:${skillRepoId}:${skillName}` : `repo:${skillRepoId}`
}

function decodeSkillDestination(value: string): { skillRepoId: string | null; skillName: string | null } {
    if (value.startsWith('skill:')) {
        const rest = value.slice('skill:'.length)
        const sepIdx = rest.indexOf(':')
        if (sepIdx > 0 && sepIdx < rest.length - 1) {
            return { skillRepoId: rest.slice(0, sepIdx), skillName: rest.slice(sepIdx + 1) }
        }
    }
    if (value.startsWith('repo:')) {
        const repoId = value.slice('repo:'.length)
        if (repoId) return { skillRepoId: repoId, skillName: null }
    }
    return { skillRepoId: null, skillName: null }
}

/**
 * dugong 2.0 "mark as correction" modal (`docs/dugong-2.0/frontend-changes.html` §5).
 *
 * Calls `POST /api/corrections/suggest` on open to fetch a fast model tier
 * recommendation, falling back seamlessly to a 4-way manual picker when
 * offline or slow. Applying `memory` writes directly to `assistant_memories`
 * (with one-click Undo); applying `lint` / `rule` / `skill` opens a `backlog`
 * worktree card in the source repository.
 */
export function MarkCorrectionDialog(props: {
    api: ApiClient
    workspaceUserId: string
    sessionId: string
    request: MarkCorrectionRequest | null
    fueStatus?: FueStatus
    onDismissFue?: () => void
    onApplied?: (request: MarkCorrectionRequest) => void
    onClose: () => void
}) {
    const { api, workspaceUserId, sessionId, request, fueStatus, onDismissFue, onApplied, onClose } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const canQueryMachines = typeof api.getMachines === 'function'
    const { machines, isLoading: machinesLoading } = useMachines(
        canQueryMachines ? api : null,
        request !== null && canQueryMachines
    )
    const hasOnlineMachine = !canQueryMachines || machinesLoading
        ? true
        : machines.some((machine) => machine.active)

    const [target, setTarget] = useState<CorrectionTarget>('memory')
    const [title, setTitle] = useState('')
    const [description, setDescription] = useState('')
    const [content, setContent] = useState('')
    const [memoryScope, setMemoryScope] = useState<'repo' | 'user'>('repo')
    const [workdir, setWorkdir] = useState<string | null>(null)
    const [skillRepos, setSkillRepos] = useState<CorrectionSkillRepoOption[]>([])
    const [skills, setSkills] = useState<CorrectionSkillOption[]>([])
    const [skillDest, setSkillDest] = useState('')
    const [suggestion, setSuggestion] = useState<CorrectionSuggestion | null>(null)
    const [loadingSuggest, setLoadingSuggest] = useState(false)
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [applied, setApplied] = useState<ApplyCorrectionResponse | null>(null)
    const [undoing, setUndoing] = useState(false)
    const [undone, setUndone] = useState(false)
    const [edited, setEdited] = useState(false)
    const [editorOpen, setEditorOpen] = useState(false)

    // Avoid clobbering manual edits if the user starts editing while the fast model is still running.
    const dirtyRef = useRef(false)
    const markEdited = () => {
        dirtyRef.current = true
        setEdited(true)
    }

    useEffect(() => {
        if (!request) return
        dirtyRef.current = false
        setEdited(false)
        setEditorOpen(false)
        const trimmed = request.text.trim()
        const defaultTarget: CorrectionTarget = request.preferRuleUpgrade ? 'rule' : 'memory'
        setTarget(defaultTarget)
        setTitle(initialSingleLine(trimmed, 60))
        setDescription(initialSingleLine(trimmed, 160))
        setContent(trimmed)
        setMemoryScope('repo')
        setWorkdir(null)
        setSkillRepos([])
        setSkills([])
        setSkillDest('')
        setSuggestion(null)
        setError(null)
        setApplied(null)
        setUndoing(false)
        setUndone(false)
        setLoadingSuggest(true)

        let cancelled = false
        void api.suggestCorrection({
            workspaceUserId,
            sessionId,
            messageText: trimmed,
            messageSeq: request.messageSeq ?? null
        }).then((res) => {
            if (cancelled) return
            const nextRepos = res.skillRepos ?? []
            const nextSkills = res.skills ?? []
            setWorkdir(res.workdir)
            setSkillRepos(nextRepos)
            setSkills(nextSkills)
            setSuggestion(res.suggestion)
            if (!res.workdir) setMemoryScope('user')
            if (res.suggestion.source === 'fallback') {
                setEditorOpen(true)
            }
            if (!dirtyRef.current) {
                const resolvedTarget = request.preferRuleUpgrade && res.suggestion.target === 'memory'
                    ? 'rule'
                    : res.suggestion.target
                setTarget(resolvedTarget)
                setTitle(res.suggestion.title)
                setDescription(res.suggestion.description)
                setContent(res.suggestion.content)
                const suggestedDest = encodeSkillDestination(res.suggestion.skillRepoId, res.suggestion.skillName)
                if (suggestedDest) {
                    setSkillDest(suggestedDest)
                } else {
                    const defaultPersonalRepo = nextRepos.find((r) => r.writable && r.scope === 'user')
                    setSkillDest(defaultPersonalRepo ? encodeSkillDestination(defaultPersonalRepo.id, null) : '')
                }
            }
        }).catch(() => {
            if (cancelled) return
            setEditorOpen(true)
            setSuggestion({
                target: defaultTarget,
                reason: '',
                title: initialSingleLine(trimmed, 60),
                description: initialSingleLine(trimmed, 160),
                content: trimmed,
                source: 'fallback',
                model: null
            })
        }).finally(() => {
            if (!cancelled) setLoadingSuggest(false)
        })

        return () => {
            cancelled = true
        }
    }, [api, workspaceUserId, sessionId, request])

    const handleSubmit = async (startCard?: boolean) => {
        if (!request || submitting) return
        const cleanTitle = title.replace(/\s+/g, ' ').trim()
        const cleanDesc = description.replace(/\s+/g, ' ').trim()
        const cleanContent = content.trim()
        if (!cleanTitle || !cleanDesc || !cleanContent) return

        const parsedSkillDest = target === 'skill' ? decodeSkillDestination(skillDest) : { skillRepoId: null, skillName: null }
        const effectiveStart = target === 'memory' ? undefined : (startCard ?? hasOnlineMachine)

        setSubmitting(true)
        setError(null)
        try {
            const res = await api.applyCorrection({
                workspaceUserId,
                sessionId,
                target,
                title: cleanTitle,
                description: cleanDesc,
                content: cleanContent,
                originalMessage: request.text.trim(),
                messageSeq: request.messageSeq ?? null,
                ...(target === 'memory' ? { memoryScope } : { start: effectiveStart }),
                ...(parsedSkillDest.skillRepoId ? { skillRepoId: parsedSkillDest.skillRepoId } : {}),
                ...(parsedSkillDest.skillName ? { skillName: parsedSkillDest.skillName } : {})
            })
            setApplied(res)
            onDismissFue?.()
            onApplied?.(request)
            if (res.target === 'memory') {
                await queryClient.invalidateQueries({ queryKey: queryKeys.assistantMemories(workspaceUserId) })
            }
            await queryClient.invalidateQueries({ queryKey: ['trust'] })
        } catch (err) {
            setError(readableError(err))
        } finally {
            setSubmitting(false)
        }
    }

    const handleUndoMemory = async () => {
        if (!applied || applied.target !== 'memory' || undoing) return
        setUndoing(true)
        setError(null)
        try {
            await api.deleteAssistantMemory(applied.memory.id)
            setUndone(true)
            await queryClient.invalidateQueries({ queryKey: queryKeys.assistantMemories(workspaceUserId) })
        } catch (err) {
            setError(readableError(err))
        } finally {
            setUndoing(false)
        }
    }

    const waitingForCleanSuggestion = loadingSuggest && !edited
    const canSubmit = !submitting
        && !waitingForCleanSuggestion
        && title.trim().length > 0
        && description.trim().length > 0
        && content.trim().length > 0

    const scopeLabel = target === 'memory' && workdir
        ? memoryScope === 'repo'
            ? t('correction.scope.repo', { repo: basenameOfPath(workdir) })
            : t('correction.scope.user')
        : null

    return (
        <Dialog open={request !== null} onOpenChange={(open) => { if (!open && !submitting) onClose() }}>
            <DialogContent className="max-w-lg" data-testid="mark-correction-dialog">
                <DialogHeader>
                    <DialogTitle>{t('correction.dialog.title')}</DialogTitle>
                    <DialogDescription className="sr-only">{t('correction.dialog.subtitle')}</DialogDescription>
                </DialogHeader>

                {fueStatus === 'engaging' && onDismissFue ? (
                    <div className="mt-3 flex items-start gap-3 border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3 py-2 text-xs">
                        <div className="min-w-0 flex-1">
                            <div className="font-semibold text-[var(--app-fg)]">{t('correction.fueTitle')}</div>
                            <p className="mt-0.5 text-[var(--app-hint)]">{t('correction.fueBody')}</p>
                        </div>
                        <button
                            type="button"
                            onClick={onDismissFue}
                            className="shrink-0 cursor-pointer rounded-full border border-[var(--app-fg)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--app-fg)] hover:bg-[var(--app-fg)] hover:text-[var(--app-bg)]"
                        >
                            {t('correction.fueGotIt')}
                        </button>
                    </div>
                ) : null}

                {applied ? (
                    <div className="mt-4 space-y-4">
                        <div
                            role="status"
                            data-testid="mark-correction-result"
                            className="border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3.5 py-3 text-sm text-[var(--app-fg)]"
                        >
                            {undone ? (
                                <span>{t('correction.done.undone')}</span>
                            ) : applied.target === 'memory' ? (
                                <span>{t('correction.done.memory', { name: applied.memory.name })}</span>
                            ) : applied.started ? (
                                <span>{t('correction.done.started', { title: applied.task.title })}</span>
                            ) : applied.startError ? (
                                <span>{t('correction.done.startFailed', { title: applied.task.title, error: applied.startError })}</span>
                            ) : (
                                <span>{t('correction.done.card', { title: applied.task.title })}</span>
                            )}
                        </div>

                        {error ? (
                            <p role="alert" className="text-xs text-[var(--app-accent)]">{error}</p>
                        ) : null}

                        <div className="flex items-center justify-end gap-2">
                            {applied.target === 'memory' && !undone ? (
                                <button
                                    type="button"
                                    disabled={undoing}
                                    onClick={() => void handleUndoMemory()}
                                    className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-fg)] px-3.5 py-1.5 text-xs font-semibold text-[var(--app-fg)] disabled:opacity-50"
                                >
                                    {t('correction.done.undo')}
                                </button>
                            ) : null}
                            <button
                                type="button"
                                onClick={onClose}
                                className="pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-4 py-1.5 text-xs font-semibold text-[var(--app-bg)]"
                            >
                                {t('button.close')}
                            </button>
                        </div>
                    </div>
                ) : (
                    <form
                        className="mt-3 space-y-3"
                        onSubmit={(event) => {
                            event.preventDefault()
                            void handleSubmit()
                        }}
                    >
                        {/* Compact single-row 4-tier pill selector */}
                        <div className="flex flex-wrap items-center gap-1.5">
                            {CORRECTION_TARGETS.map((option) => {
                                const selected = target === option
                                const isRecommended = suggestion?.source === 'model' && suggestion.target === option
                                return (
                                    <button
                                        key={option}
                                        type="button"
                                        data-testid={`correction-target-${option}`}
                                        title={t(`correction.target.${option}Hint`)}
                                        onClick={() => {
                                            markEdited()
                                            setTarget(option)
                                        }}
                                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-colors duration-300 ${
                                            selected
                                                ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                : 'border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                        }`}
                                    >
                                        <span>{t(`correction.target.${option}`)}</span>
                                        {isRecommended ? (
                                            <span className={selected ? 'opacity-80' : 'text-[var(--app-accent)]'}>
                                                · {t('correction.dialog.recommended')}
                                            </span>
                                        ) : null}
                                    </button>
                                )
                            })}
                        </div>

                        {/* Skill destination picker when saving to Skill tier and synced repos exist */}
                        {target === 'skill' && (skillRepos.length > 0 || skills.length > 0) ? (
                            <label className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="shrink-0 font-semibold text-[var(--app-hint)]">
                                    {t('correction.skill.destination')}
                                </span>
                                <select
                                    data-testid="correction-skill-destination"
                                    value={skillDest}
                                    disabled={submitting}
                                    onChange={(event) => {
                                        markEdited()
                                        setSkillDest(event.target.value)
                                    }}
                                    className="min-w-0 flex-1 cursor-pointer border-0 border-b border-[var(--app-rule)] bg-[var(--app-bg)] py-1 text-xs font-medium text-[var(--app-fg)] focus:border-[var(--app-accent)] focus:outline-none"
                                >
                                    {skills.length > 0 ? (
                                        <optgroup label={t('correction.skill.groupRefine')}>
                                            {skills.map((skill) => {
                                                const value = encodeSkillDestination(skill.repoId, skill.name)
                                                return (
                                                    <option key={value} value={value}>
                                                        {t('correction.skill.refineOption', { repo: skill.repoName, name: skill.name })}
                                                    </option>
                                                )
                                            })}
                                        </optgroup>
                                    ) : null}
                                    <optgroup label={t('correction.skill.groupCreate')}>
                                        {skillRepos.map((repo) => {
                                            const value = encodeSkillDestination(repo.id, null)
                                            return (
                                                <option key={value} value={value}>
                                                    {t('correction.skill.createInRepoOption', { repo: repo.name })}
                                                </option>
                                            )
                                        })}
                                        {workdir ? (
                                            <option value="">
                                                {t('correction.skill.createInCurrentOption', { repo: basenameOfPath(workdir) })}
                                            </option>
                                        ) : null}
                                    </optgroup>
                                </select>
                            </label>
                        ) : null}

                        {/* One-line rationale + scope summary */}
                        {loadingSuggest ? (
                            <div className="flex items-center gap-2 text-xs text-[var(--app-hint)]">
                                <Spinner size="sm" label={null} className="text-current" />
                                <span>{t('correction.dialog.classifying')}</span>
                            </div>
                        ) : suggestion?.source === 'model' ? (
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)]">
                                {suggestion.reason ? <span>{suggestion.reason}</span> : null}
                                {suggestion.model ? (
                                    <span className="font-medium text-[var(--app-fg)]">
                                        {t('correction.dialog.recommendedBy', { model: suggestion.model })}
                                    </span>
                                ) : null}
                                {scopeLabel ? (
                                    <span>· {scopeLabel}</span>
                                ) : null}
                            </div>
                        ) : suggestion?.source === 'fallback' ? (
                            <p className="text-xs text-[var(--app-hint)]">{t('correction.dialog.fallbackHint')}</p>
                        ) : (
                            <p className="text-xs text-[var(--app-hint)]">{t(`correction.target.${target}Hint`)}</p>
                        )}

                        {/* Clean preview card by default; full fields behind "+ Edit" toggle */}
                        {!editorOpen ? (
                            <div
                                data-testid="correction-preview"
                                className="border-l-2 border-[var(--app-fg)] bg-[var(--app-subtle-bg)] px-3.5 py-2.5"
                            >
                                {waitingForCleanSuggestion ? (
                                    <p className="text-xs text-[var(--app-hint)]">{t('correction.dialog.distilling')}</p>
                                ) : (
                                    <>
                                        <div className="text-[13px] font-semibold text-[var(--app-fg)]">{title}</div>
                                        <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-[var(--app-hint)]">
                                            {content}
                                        </p>
                                    </>
                                )}
                            </div>
                        ) : (
                            <div data-testid="correction-editor" className="space-y-3 border-t border-[var(--app-border)] pt-3">
                                {target === 'memory' && workdir ? (
                                    <div className="flex flex-wrap items-center gap-2 text-xs">
                                        <span className="text-[var(--app-hint)]">{t('correction.field.scope')}</span>
                                        <button
                                            type="button"
                                            onClick={() => setMemoryScope('repo')}
                                            className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors duration-300 ${
                                                memoryScope === 'repo'
                                                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                            }`}
                                        >
                                            {t('correction.scope.repo', { repo: basenameOfPath(workdir) })}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setMemoryScope('user')}
                                            className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors duration-300 ${
                                                memoryScope === 'user'
                                                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                    : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'
                                            }`}
                                        >
                                            {t('correction.scope.user')}
                                        </button>
                                    </div>
                                ) : null}

                                <label className="block">
                                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('correction.field.title')}</span>
                                    <input
                                        type="text"
                                        value={title}
                                        maxLength={80}
                                        disabled={submitting}
                                        onChange={(event) => {
                                            markEdited()
                                            setTitle(event.target.value)
                                        }}
                                        className="mt-1 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-sm text-[var(--app-fg)] focus:border-[var(--app-accent)] focus:outline-none"
                                    />
                                </label>

                                <label className="block">
                                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('correction.field.description')}</span>
                                    <input
                                        type="text"
                                        value={description}
                                        maxLength={200}
                                        disabled={submitting}
                                        onChange={(event) => {
                                            markEdited()
                                            setDescription(event.target.value)
                                        }}
                                        className="mt-1 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-xs text-[var(--app-fg)] focus:border-[var(--app-accent)] focus:outline-none"
                                    />
                                </label>

                                <label className="block">
                                    <span className="pw-eyebrow text-[var(--app-hint)]">{t('correction.field.content')}</span>
                                    <textarea
                                        rows={4}
                                        value={content}
                                        maxLength={6000}
                                        disabled={submitting}
                                        onChange={(event) => {
                                            markEdited()
                                            setContent(event.target.value)
                                        }}
                                        className="mt-1 w-full resize-y border border-[var(--app-border)] bg-[var(--app-bg)] p-2 text-xs leading-relaxed text-[var(--app-fg)] focus:border-[var(--app-fg)] focus:outline-none"
                                    />
                                </label>
                            </div>
                        )}

                        {target !== 'memory' && !hasOnlineMachine ? (
                            <p data-testid="correction-offline-hint" className="text-xs text-[var(--app-hint)]">
                                {t('correction.dialog.offlineBacklogHint')}
                            </p>
                        ) : null}

                        {error ? (
                            <p role="alert" className="text-xs text-[var(--app-accent)]">{error}</p>
                        ) : null}

                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--app-border)] pt-3">
                            <button
                                type="button"
                                data-testid="correction-toggle-editor"
                                disabled={submitting}
                                onClick={() => setEditorOpen((open) => !open)}
                                className="cursor-pointer text-xs font-semibold text-[var(--app-hint)] transition-colors duration-300 hover:text-[var(--app-fg)] disabled:opacity-50"
                            >
                                {editorOpen ? t('correction.dialog.hideEditor') : t('correction.dialog.editDetails')}
                            </button>
                            <div className="flex flex-wrap items-center gap-2">
                                <button
                                    type="button"
                                    disabled={submitting}
                                    onClick={onClose}
                                    className="cursor-pointer px-3 py-1.5 text-xs font-semibold text-[var(--app-hint)] hover:text-[var(--app-fg)] disabled:opacity-50"
                                >
                                    {t('button.cancel')}
                                </button>
                                {target !== 'memory' && hasOnlineMachine ? (
                                    <button
                                        type="button"
                                        data-testid="correction-submit-backlog"
                                        disabled={!canSubmit}
                                        onClick={() => void handleSubmit(false)}
                                        className="pw-ghost-sweep cursor-pointer rounded-full border border-[var(--app-border)] px-3.5 py-1.5 text-xs font-semibold text-[var(--app-fg)] hover:border-[var(--app-fg)] disabled:opacity-50"
                                    >
                                        {t('correction.submit.backlog')}
                                    </button>
                                ) : null}
                                <button
                                    type="submit"
                                    disabled={!canSubmit}
                                    className="pw-sweep cursor-pointer rounded-full border border-[var(--app-fg)] bg-[var(--app-fg)] px-4 py-1.5 text-xs font-semibold text-[var(--app-bg)] disabled:opacity-50"
                                >
                                    {submitting
                                        ? t('correction.submit.saving')
                                        : target === 'memory'
                                            ? t('correction.submit.memory')
                                            : !hasOnlineMachine
                                                ? t('correction.submit.backlog')
                                                : target === 'skill' && decodeSkillDestination(skillDest).skillName
                                                    ? t('correction.submit.refineSkill')
                                                    : t('correction.submit.card')}
                                </button>
                            </div>
                        </div>
                    </form>
                )}
            </DialogContent>
        </Dialog>
    )
}
