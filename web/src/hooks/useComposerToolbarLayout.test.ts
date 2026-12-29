import { beforeEach, describe, expect, it } from 'vitest'
import {
    COMPOSER_TOOLBAR_ITEM_IDS,
    DEFAULT_COMPOSER_TOOLBAR_LAYOUT,
    moveComposerToolbarItem,
    moveComposerToolbarItemInSingleLayout,
    normalizeComposerToolbarLayout,
} from './useComposerToolbarLayout'

describe('DEFAULT_COMPOSER_TOOLBAR_LAYOUT', () => {
    it('keeps only attachment visible by default and folds advanced tools into hidden', () => {
        expect(DEFAULT_COMPOSER_TOOLBAR_LAYOUT.left).toEqual(['attachment'])
        expect(DEFAULT_COMPOSER_TOOLBAR_LAYOUT.right).toEqual([])
        expect(DEFAULT_COMPOSER_TOOLBAR_LAYOUT.hidden).toEqual([
            'settings',
            'expand',
            'terminal',
            'scratchlist',
            'schedule',
            'switch',
            'voiceMic',
            'abort',
        ])
    })
})

describe('normalizeComposerToolbarLayout', () => {
    beforeEach(() => localStorage.clear())

    it('falls back to the default layout for invalid data', () => {
        expect(normalizeComposerToolbarLayout(null)).toEqual(DEFAULT_COMPOSER_TOOLBAR_LAYOUT)
    })

    it('keeps valid order, removes duplicates, and appends newly introduced items', () => {
        const result = normalizeComposerToolbarLayout({
            mode: 'split',
            left: ['settings', 'attachment', 'settings', 'unknown'],
            right: ['abort', 'schedule', 'attachment'],
        })

        expect(result.mode).toBe('split')
        expect(result.left.slice(0, 2)).toEqual(['settings', 'attachment'])
        expect(result.right).toEqual(['abort', 'schedule'])
        expect([...result.left, ...result.right, ...result.hidden]).toHaveLength(COMPOSER_TOOLBAR_ITEM_IDS.length)
    })

    it('preserves hidden tools and keeps newly introduced tools visible', () => {
        const result = normalizeComposerToolbarLayout({
            mode: 'left',
            left: ['attachment'],
            right: [],
            hidden: ['settings', 'abort', 'settings'],
        })

        expect(result.hidden).toEqual(['settings', 'abort'])
        expect(result.left).toContain('schedule')
        expect(result.left).not.toContain('settings')
    })

    it('moves tools between visible and hidden groups without duplication', () => {
        const visible = moveComposerToolbarItem(DEFAULT_COMPOSER_TOOLBAR_LAYOUT, 'terminal', 'right', 0)
        expect(visible.hidden).not.toContain('terminal')
        expect(visible.right).toEqual(['terminal'])

        const hiddenAgain = moveComposerToolbarItem(visible, 'terminal', 'hidden', 0)
        expect(hiddenAgain.hidden[0]).toBe('terminal')
        expect(hiddenAgain.right).toEqual([])
    })

    it('reorders across a hidden split boundary in single-column modes', () => {
        const layout = normalizeComposerToolbarLayout({
            mode: 'right',
            left: ['attachment', 'settings', 'terminal'],
            right: ['abort', 'switch', 'voiceMic', 'scratchlist', 'schedule'],
        })
        const result = moveComposerToolbarItemInSingleLayout(layout, 'attachment', 4)

        // `attachment` lands at index 4, which is what this exercises; the item
        // the input layout omitted (expand) is appended by normalize.
        const order = [...result.left, ...result.right]
        expect(order.indexOf('attachment')).toBe(4)
        expect(order).toEqual([
            'settings',
            'terminal',
            'expand',
            'abort',
            'attachment',
            'switch',
            'voiceMic',
            'scratchlist',
            'schedule',
        ])
        expect(result.left).toHaveLength(layout.left.length)
    })
})
