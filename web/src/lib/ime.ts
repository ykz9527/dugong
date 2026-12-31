const IME_KEY_CODE = 229

export interface ImeKeyboardEventLike {
    isComposing?: boolean
    keyCode?: number
    nativeEvent?: {
        isComposing?: boolean
        keyCode?: number
    } | null
}

/**
 * Returns true when a keydown event belongs to an active IME composition.
 * Checks both standard `isComposing` (React synthetic and native DOM events)
 * and `keyCode === 229` for Safari/WebKit confirmation keystrokes where
 * `compositionend` fires before `keydown`.
 */
export function isImeComposing(event: ImeKeyboardEventLike): boolean {
    const nativeEvent = event.nativeEvent
    return Boolean(
        event.isComposing
        || nativeEvent?.isComposing
        || event.keyCode === IME_KEY_CODE
        || nativeEvent?.keyCode === IME_KEY_CODE
    )
}
