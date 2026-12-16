import { describe, expect, it } from 'vitest'
import en from './en'
import zhCN from './zh-CN'

describe('bugReport locale titles', () => {
    it.each([['en', en], ['zh-CN', zhCN]])('%s: mine and all differ', (_n, dict) => {
        const d = dict as Record<string, string>
        expect(d['bugReport.mine']).not.toBe(d['bugReport.all'])
    })
})
