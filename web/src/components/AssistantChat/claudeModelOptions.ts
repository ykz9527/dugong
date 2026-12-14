import { CLAUDE_MODEL_PRESETS, getClaudeModelLabel } from '@hapi/protocol'
import type { ClaudeModelSummary } from '@hapi/protocol/apiTypes'
import type { Metadata } from '@hapi/protocol/schemas'

export type ClaudeComposerModelOption = {
    value: string | null
    label: string
    /** The id Claude Code resolves this choice to on the session's machine. */
    resolvedModel?: string
    /** Claude Code on that machine does not offer it (e.g. not in `availableModels`). */
    unavailable?: boolean
    /** A model Claude Code lists as an older version (Opus 5, Sonnet 4.6, ...): shown in its own group. */
    group?: 'otherVersions'
}

function isClaudeAlias(value: string): boolean {
    return (CLAUDE_MODEL_PRESETS as readonly string[]).includes(value)
}

function normalizeClaudeComposerModel(model?: string | null): string | null {
    const trimmedModel = model?.trim()
    if (!trimmedModel || trimmedModel === 'auto' || trimmedModel === 'default') {
        return null
    }

    return trimmedModel
}

/**
 * The Claude model choices. Once the session's machine has answered, they are
 * Claude Code's own list there, in its order and under its names, so a Claude
 * Code update (a new version, an alias dropped by `availableModels`) shows up
 * without a dugong change. Until then, or when the machine cannot answer, the
 * plain alias presets stand in. A current model neither names stays listed.
 */
export function getClaudeComposerModelOptions(
    currentModel?: string | null,
    catalog?: readonly ClaudeModelSummary[]
): ClaudeComposerModelOption[] {
    const normalizedCurrentModel = normalizeClaudeComposerModel(currentModel)
    const hasCatalog = Boolean(catalog && catalog.length > 0)
    const options = catalog && hasCatalog ? getClaudeCatalogOptions(catalog) : getClaudePresetOptions()

    if (normalizedCurrentModel && !options.some((option) => option.value === normalizedCurrentModel)) {
        options.splice(1, 0, {
            value: normalizedCurrentModel,
            label: getClaudeModelLabel(normalizedCurrentModel) ?? nameFromModelId(normalizedCurrentModel) ?? normalizedCurrentModel,
            // Nothing of its family on the machine's list (Fable left out of
            // `availableModels`): Claude Code silently runs the default instead.
            ...(catalog && hasCatalog && !catalog.some((entry) => mentionsFamily(entry, familyOf(normalizedCurrentModel)))
                ? { unavailable: true }
                : {})
        })
    }
    return options
}

function getClaudePresetOptions(): ClaudeComposerModelOption[] {
    return [
        { value: null, label: 'Default' },
        ...CLAUDE_MODEL_PRESETS.map((model) => ({
            value: model,
            label: getClaudeModelLabel(model) ?? model
        }))
    ]
}

const ONE_M_SUFFIX = '[1m]'
// Claude model ids as Claude Code reports them: claude-opus-5-5, claude-sonnet-4-5-20250929.
const CLAUDE_MODEL_ID_PATTERN = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/

/** "Opus 5.5" from `claude-opus-5-5`; null for anything else. */
function nameFromModelId(id: string): string | null {
    const match = CLAUDE_MODEL_ID_PATTERN.exec(id)
    if (!match) return null
    const [, family, major, minor] = match
    return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${minor ? `${major}.${minor}` : major}`
}

/** `opus` from `opus[1m]` or `claude-opus-5-5`. */
function familyOf(model: string): string {
    const base = model.endsWith(ONE_M_SUFFIX) ? model.slice(0, -ONE_M_SUFFIX.length) : model
    return CLAUDE_MODEL_ID_PATTERN.exec(base)?.[1] ?? base
}

/** Claude Code's name for an entry; older Claude Code names say only "Opus", so the version comes from its id. */
function entryName(entry: ClaudeModelSummary): string {
    if (/\d/.test(entry.displayName) || !entry.resolvedModel) return entry.displayName
    return nameFromModelId(entry.resolvedModel) ?? entry.displayName
}

function mentionsFamily(entry: ClaudeModelSummary, family: string): boolean {
    const pattern = new RegExp(`(^|-)${family}(-|\\[|$)`)
    return pattern.test(entry.value) || (entry.resolvedModel !== null && pattern.test(entry.resolvedModel))
}

/**
 * Claude Code's list as choices. Default carries the version it runs
 * ("Default · Opus 5.5"). Claude Code lists no `[1m]` entries, yet takes
 * `opus[1m]`, `sonnet[1m]` and `fable[1m]`: each listed alias of those gets
 * its 1M choice right after it. What Claude Code itself tucks away as older
 * versions (`overflow`) goes to the "other versions" group.
 */
function getClaudeCatalogOptions(catalog: readonly ClaudeModelSummary[]): ClaudeComposerModelOption[] {
    const byValue = new Map(catalog.map((entry) => [entry.value, entry]))
    const defaultResolved = byValue.get('default')?.resolvedModel
    const nameOf = (resolved: string) => {
        const entry = catalog.find((candidate) => candidate.value !== 'default' && candidate.resolvedModel === resolved)
        return entry ? entryName(entry) : nameFromModelId(resolved) ?? resolved
    }
    const defaultOption: ClaudeComposerModelOption = defaultResolved
        ? { value: null, label: `Default · ${nameOf(defaultResolved)}`, resolvedModel: defaultResolved }
        : { value: null, label: 'Default' }

    const main: ClaudeComposerModelOption[] = [defaultOption]
    const otherVersions: ClaudeComposerModelOption[] = []
    const seen = new Set<string>(['default'])
    for (const entry of catalog) {
        if (seen.has(entry.value)) continue
        seen.add(entry.value)
        const name = entryName(entry)
        const option: ClaudeComposerModelOption = {
            value: entry.value,
            label: entry.value.endsWith(ONE_M_SUFFIX) && !name.endsWith('1M') ? `${name} 1M` : name,
            ...(entry.resolvedModel ? { resolvedModel: entry.resolvedModel } : {})
        }
        if (entry.overflow) {
            otherVersions.push({ ...option, group: 'otherVersions' })
            continue
        }
        main.push(option)
        const oneM = `${entry.value}${ONE_M_SUFFIX}`
        if (isClaudeAlias(oneM) && !byValue.has(oneM)) {
            seen.add(oneM)
            main.push({ ...option, value: oneM, label: `${name} 1M` })
        }
    }
    return [...main, ...otherVersions]
}

/**
 * The new-session model select for Claude once the machine's list is known
 * (null before: the dialog keeps its plain alias list). Default is `auto`
 * there; the other versions sit in an optgroup named `otherVersionsLabel`.
 */
export function getClaudeNewSessionModelOptions(
    catalog: readonly ClaudeModelSummary[],
    otherVersionsLabel: string
): Array<{ value: string; label: string; group?: string }> | null {
    if (catalog.length === 0) return null
    return getClaudeComposerModelOptions(null, catalog).map((option) => ({
        value: option.value ?? 'auto',
        label: option.label,
        ...(option.group ? { group: otherVersionsLabel } : {})
    }))
}

export function getNextClaudeComposerModel(
    currentModel?: string | null,
    catalog?: readonly ClaudeModelSummary[]
): string | null {
    const normalizedCurrentModel = normalizeClaudeComposerModel(currentModel)
    const options = getClaudeComposerModelOptions(normalizedCurrentModel, catalog).filter((option) => !option.unavailable)
    const currentIndex = options.findIndex((option) => option.value === normalizedCurrentModel)

    if (currentIndex === -1) {
        return options[0]?.value ?? null
    }

    return options[(currentIndex + 1) % options.length]?.value ?? null
}

/**
 * The model Claude Code actually runs for the current selection, as it
 * reported it. Null when it has not reported one for this selection yet (a
 * new session, or a switch whose first turn has not started): never guessed.
 */
export function getClaudeResolvedModel(
    metadata: Pick<Metadata, 'claudeResolvedModel'> | null | undefined,
    currentModel?: string | null
): string | null {
    const resolved = metadata?.claudeResolvedModel
    if (!resolved) return null
    return resolved.selected === normalizeClaudeComposerModel(currentModel) ? resolved.model : null
}
