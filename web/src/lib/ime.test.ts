import { describe, expect, it } from 'vitest'
import { isImeComposing } from './ime'

describe('isImeComposing', () => {
    it('detects nativeEvent.isComposing on React synthetic events', () => {
        expect(isImeComposing({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true)
    })

    it('detects top-level isComposing on native DOM KeyboardEvents', () => {
        expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true)
    })

    it('detects Safari/WebKit keyCode 229 even when isComposing is false', () => {
        expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true)
        expect(isImeComposing({
            isComposing: false,
            keyCode: 13,
            nativeEvent: { isComposing: false, keyCode: 229 },
        })).toBe(true)
    })

    it('returns false for ordinary Enter keystrokes', () => {
        expect(isImeComposing({
            isComposing: false,
            keyCode: 13,
            nativeEvent: { isComposing: false, keyCode: 13 },
        })).toBe(false)
        expect(isImeComposing({ nativeEvent: null })).toBe(false)
    })
})
