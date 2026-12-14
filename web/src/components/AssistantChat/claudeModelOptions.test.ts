import { describe, expect, it } from 'vitest'
import {
    getClaudeComposerModelOptions,
    getClaudeNewSessionModelOptions,
    getClaudeResolvedModel,
    getNextClaudeComposerModel
} from './claudeModelOptions'

describe('getClaudeComposerModelOptions', () => {
    it('includes the active non-preset Claude model in the options list', () => {
        expect(getClaudeComposerModelOptions('claude-opus-4-1-20250805')).toEqual([
            { value: null, label: 'Default' },
            { value: 'claude-opus-4-1-20250805', label: 'Opus 4.1' },
            { value: 'sonnet', label: 'Sonnet' },
            { value: 'sonnet[1m]', label: 'Sonnet 1M' },
            { value: 'opus', label: 'Opus' },
            { value: 'opus[1m]', label: 'Opus 1M' },
            { value: 'fable', label: 'Fable' },
            { value: 'fable[1m]', label: 'Fable 1M' },
            { value: 'haiku', label: 'Haiku' },
        ])
    })

    it('does not duplicate preset Claude models', () => {
        expect(getClaudeComposerModelOptions('opus')).toEqual([
            { value: null, label: 'Default' },
            { value: 'sonnet', label: 'Sonnet' },
            { value: 'sonnet[1m]', label: 'Sonnet 1M' },
            { value: 'opus', label: 'Opus' },
            { value: 'opus[1m]', label: 'Opus 1M' },
            { value: 'fable', label: 'Fable' },
            { value: 'fable[1m]', label: 'Fable 1M' },
            { value: 'haiku', label: 'Haiku' },
        ])
    })
})

describe('getNextClaudeComposerModel', () => {
    it('cycles from a non-preset Claude model to the next selectable model instead of auto', () => {
        expect(getNextClaudeComposerModel('claude-opus-4-1-20250805')).toBe('sonnet')
    })
})

describe('getClaudeResolvedModel', () => {
    const metadata = { claudeResolvedModel: { selected: null, model: 'claude-opus-5-5' } }

    it('answers the selection it was reported for; Default matches null and "default"', () => {
        expect(getClaudeResolvedModel(metadata, null)).toBe('claude-opus-5-5')
        expect(getClaudeResolvedModel(metadata, 'default')).toBe('claude-opus-5-5')
    })

    it('stays empty for another selection or before any report', () => {
        expect(getClaudeResolvedModel(metadata, 'sonnet')).toBeNull()
        expect(getClaudeResolvedModel({}, null)).toBeNull()
        expect(getClaudeResolvedModel(null, null)).toBeNull()
    })
})

describe('Claude options from Claude Code\'s own list (2.1.346 on 37.1, 2026-12-13)', () => {
    // availableModels there is sonnet/opus/haiku: no Fable.
    const catalog = [
        { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
        { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
        { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', overflow: true },
        { value: 'claude-sonnet-5', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet 5', overflow: true },
        { value: 'claude-opus-5', resolvedModel: 'claude-opus-5', displayName: 'Opus 5', overflow: true },
        { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8', overflow: true }
    ]

    it('lists what Claude Code lists, in its order, 1M after its alias, older versions in their own group', () => {
        expect(getClaudeComposerModelOptions(null, catalog).map((option) => [option.value, option.label, option.group ?? null])).toEqual([
            [null, 'Default · Opus 5.5', null],
            ['opus', 'Opus 5.5', null],
            ['opus[1m]', 'Opus 5.5 1M', null],
            ['sonnet', 'Sonnet 5.5', null],
            ['sonnet[1m]', 'Sonnet 5.5 1M', null],
            ['haiku', 'Haiku 5.5', null],
            ['claude-haiku-4-5-20251001', 'Haiku 4.5', 'otherVersions'],
            ['claude-sonnet-5', 'Sonnet 5', 'otherVersions'],
            ['claude-opus-5', 'Opus 5', 'otherVersions'],
            ['claude-opus-4-8', 'Opus 4.8', 'otherVersions'],
        ])
    })

    it('follows a newer list without a dugong change', () => {
        const newer = [
            ...catalog.slice(0, 1),
            { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6' },
            { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', overflow: true }
        ]
        expect(getClaudeComposerModelOptions(null, newer).map((option) => option.label)).toEqual(
            ['Default · Opus 5.5', 'Opus 5.6', 'Opus 5.6 1M', 'Opus 5.5']
        )
    })

    it('keeps a current model the list lacks, greyed when Claude Code would run the default instead', () => {
        const pinned = getClaudeComposerModelOptions('claude-opus-4-1-20250805', catalog)
        expect(pinned[1]).toEqual({ value: 'claude-opus-4-1-20250805', label: 'Opus 4.1' })
        expect(getClaudeComposerModelOptions('fable', catalog)[1]).toEqual({ value: 'fable', label: 'Fable', unavailable: true })
        expect(getClaudeComposerModelOptions('claude-opus-5', catalog).filter((option) => option.value === 'claude-opus-5')).toHaveLength(1)
    })

    it('cycles through the listed choices only', () => {
        expect(getNextClaudeComposerModel('haiku', catalog)).toBe('claude-haiku-4-5-20251001')
        expect(getNextClaudeComposerModel('fable', catalog)).toBeNull()
    })

    it('fills the new-session select the same way, Default as auto and the versions in a named group', () => {
        const options = getClaudeNewSessionModelOptions(catalog, 'Other versions')
        expect(options?.[0]).toEqual({ value: 'auto', label: 'Default · Opus 5.5' })
        expect(options?.find((option) => option.value === 'claude-opus-5')).toEqual(
            { value: 'claude-opus-5', label: 'Opus 5', group: 'Other versions' }
        )
        expect(getClaudeNewSessionModelOptions([], 'Other versions')).toBeNull()
    })
})

describe('Claude options with an older Claude Code list (2.1.323 on 37.2, no availableModels)', () => {
    const catalog = [
        { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus' },
        { value: 'claude-fable-5-1[1m]', resolvedModel: 'claude-fable-5-1', displayName: 'Fable' },
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet' },
        { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku' }
    ]

    it('takes the version from the id when the name has none; no overflow flag means no other-versions group', () => {
        const options = getClaudeComposerModelOptions(null, catalog)
        expect(options.map((option) => option.label)).toEqual([
            'Default · Opus 5.5',
            'Opus 5.5',
            'Opus 5.5 1M',
            'Fable 5.1 1M',
            'Sonnet 5.5',
            'Sonnet 5.5 1M',
            'Haiku 5.5',
        ])
        expect(options.some((option) => option.group || option.unavailable)).toBe(false)
        // Fable is on the list there, so a session already on `fable` stays pickable.
        expect(getClaudeComposerModelOptions('fable', catalog)[1]).toEqual({ value: 'fable', label: 'Fable' })
    })
})
