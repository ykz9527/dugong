import { describe, expect, it } from 'vitest'
import { extractOneShotResult } from './oneShot'

describe('extractOneShotResult', () => {
    it('ignores non-result stream messages', () => {
        expect(extractOneShotResult({ type: 'assistant', result: 'ignored' })).toBeNull()
    })

    it('returns non-empty text for successful results', () => {
        expect(extractOneShotResult({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: '{"summary":"ok","findings":[]}'
        })).toBe('{"summary":"ok","findings":[]}')
    })

    it('throws when is_error is true even if result carries quota text', () => {
        expect(() => extractOneShotResult({
            type: 'result',
            subtype: 'success',
            is_error: true,
            result: "You've hit your weekly limit · resets Dec 21, 6am"
        })).toThrow("You've hit your weekly limit · resets Dec 21, 6am")
    })

    it('throws when subtype is not success', () => {
        expect(() => extractOneShotResult({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: false,
            errors: ['upstream timeout']
        })).toThrow('upstream timeout')
    })

    it('throws when a successful result contains no text', () => {
        expect(() => extractOneShotResult({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: '   '
        })).toThrow('One-shot prompt returned no text (success)')
    })
})
