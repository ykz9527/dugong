import type { Element as HastElement, ElementContent } from 'hast'

/**
 * Custom remark + micromark TeX math plugin.
 *
 * Supports all common TeX math notations emitted by LLMs and authors:
 *   1. Block `$$ ... $$` (multiline fenced, single-line on its own line, or
 *      multiline with content on the opening/closing lines such as
 *      `$$ \begin{aligned} ... \end{aligned} $$`).
 *   2. Block `\[ ... \]` (multiline or single-line on its own line).
 *   3. Inline `\( ... \)` and inline `\[ ... \]` (display-mode inside prose/tables).
 *   4. Inline `$$ ... $$` (mid-sentence) and currency/shell-safe inline `$ ... $`.
 *
 * Inline single-dollar `$ ... $` follows strict Pandoc-inspired boundaries so
 * prose with currency amounts ("$200/mo ... $80 bill", "$5-$10") and shell
 * variables ("$HOME/$USER", "$FOO:$BAR", "${A}/${B}", "($foo) and ($bar)")
 * stays literal text while real math ("$E = mc^2$", "语义熵$H(Y|X)$的定义")
 * renders cleanly via KaTeX.
 */

type Code = number | null
type State = (code: Code) => State | undefined

interface Token {
    type: string
}

interface Effects {
    enter(type: string, fields?: Record<string, unknown>): Token
    exit(type: string): Token
    consume(code: Code): void
    attempt(construct: PartialConstruct, ok: State, nok: State): State
}

interface Event {
    0: 'enter' | 'exit'
    1: Token
    2: { sliceSerialize(token: Token, expandTabs?: boolean): string }
}

interface TokenizeContext {
    previous: Code
    events: Event[]
    interrupt?: boolean
    parser: {
        lazy: Record<number, boolean>
        constructs: { disable: { null?: string[] } }
    }
    now(): { line: number; column: number; offset: number }
}

type Tokenizer = (this: TokenizeContext, effects: Effects, ok: State, nok: State) => State

interface PartialConstruct {
    tokenize: Tokenizer
    partial: true
}

interface Construct {
    name: string
    tokenize: Tokenizer
    concrete?: boolean
    previous?: (this: TokenizeContext, code: Code) => boolean
}

interface CompileContext {
    stack: Array<{ type: string; value?: string; data?: Record<string, unknown> }>
    enter(node: Record<string, unknown>, token: Token): void
    exit(token: Token): void
    buffer(): void
    resume(): string
    config: {
        enter: { data: (this: CompileContext, token: Token) => void }
        exit: { data: (this: CompileContext, token: Token) => void }
    }
}

const CODE_DOLLAR = 36 // $
const CODE_LPAREN = 40 // (
const CODE_RPAREN = 41 // )
const CODE_LBRACKET = 91 // [
const CODE_BACKSLASH = 92 // \
const CODE_RBRACKET = 93 // ]
const CODE_LBRACE = 123 // {

function isLineEnding(code: Code): boolean {
    return code === -5 || code === -4 || code === -3
}

function isSpaceOrTab(code: Code): boolean {
    return code === -2 || code === -1 || code === 32
}

function isAsciiAlphanumeric(code: Code): boolean {
    if (code === null) return false
    return (
        (code >= 48 && code <= 57) // 0-9
        || (code >= 65 && code <= 90) // A-Z
        || (code >= 97 && code <= 122) // a-z
    )
}

function consumeSpaces(effects: Effects, next: State, type: string, max?: number): State {
    let size = 0
    return start

    function start(code: Code): State | undefined {
        if (isSpaceOrTab(code) && (max === undefined || size < max)) {
            effects.enter(type)
            return more(code)
        }
        return next(code)
    }

    function more(code: Code): State | undefined {
        if (isSpaceOrTab(code) && (max === undefined || size < max)) {
            effects.consume(code)
            size++
            return more
        }
        effects.exit(type)
        return next(code)
    }
}

const nonLazyContinuation: PartialConstruct = {
    partial: true,
    tokenize(effects, ok, nok) {
        const self = this
        return start

        function start(code: Code): State | undefined {
            if (code === null) {
                return nok(code)
            }
            effects.enter('texMathFlowLineEnding')
            effects.consume(code)
            effects.exit('texMathFlowLineEnding')
            return lineStart
        }

        function lineStart(code: Code): State | undefined {
            return self.parser.lazy[self.now().line] ? nok(code) : ok(code)
        }
    },
}

function getInitialIndent(ctx: TokenizeContext): number {
    const tail = ctx.events[ctx.events.length - 1]
    return tail && tail[1].type === 'linePrefix'
        ? tail[2].sliceSerialize(tail[1], true).length
        : 0
}

function isCodeIndentedDisabled(ctx: TokenizeContext): boolean {
    return Boolean(ctx.parser.constructs.disable.null?.includes('codeIndented'))
}

// ── Flow construct: $$ ... $$ ────────────────────────────────────────────────

const mathFlowDollar: Construct = {
    name: 'texMathFlowDollar',
    concrete: true,
    tokenize(effects, ok, nok) {
        const self = this
        const initialSize = getInitialIndent(self)
        let sizeOpen = 0
        let openedPureFence = false
        let hasNonWhitespace = false

        const closingFenceAtEol: PartialConstruct = {
            partial: true,
            tokenize(eff, okClose, nokClose) {
                let count = 0
                return startClose

                function startClose(code: Code): State | undefined {
                    if (code !== CODE_DOLLAR) return nokClose(code)
                    eff.enter('texMathFlowFence')
                    return countDollars(code)
                }

                function countDollars(code: Code): State | undefined {
                    if (code === CODE_DOLLAR) {
                        eff.consume(code)
                        count++
                        return countDollars
                    }
                    if (count < sizeOpen) {
                        return nokClose(code)
                    }
                    eff.exit('texMathFlowFence')
                    return consumeSpaces(eff, afterDollars, 'whitespace')(code)
                }

                function afterDollars(code: Code): State | undefined {
                    if (code === null || isLineEnding(code)) {
                        return okClose(code)
                    }
                    return nokClose(code)
                }
            },
        }

        const closingLinePrefixAndFence: PartialConstruct = {
            partial: true,
            tokenize(eff, okClose, nokClose) {
                const maxPrefix = isCodeIndentedDisabled(self) ? undefined : 3
                return consumeSpaces(eff, beforeSeq, 'linePrefix', maxPrefix)

                function beforeSeq(code: Code): State | undefined {
                    if (code !== CODE_DOLLAR) return nokClose(code)
                    return eff.attempt(closingFenceAtEol, okClose, nokClose)(code)
                }
            },
        }

        return start

        function start(code: Code): State | undefined {
            effects.enter('texMathFlow')
            effects.enter('texMathFlowFence')
            return sequenceOpen(code)
        }

        function sequenceOpen(code: Code): State | undefined {
            if (code === CODE_DOLLAR) {
                effects.consume(code)
                sizeOpen++
                return sequenceOpen
            }
            if (sizeOpen < 2) {
                return nok(code)
            }
            effects.exit('texMathFlowFence')
            return consumeSpaces(effects, afterOpenSpaces, 'whitespace')(code)
        }

        function afterOpenSpaces(code: Code): State | undefined {
            if (code === null || isLineEnding(code)) {
                openedPureFence = true
                if (self.interrupt) {
                    effects.exit('texMathFlow')
                    return ok(code)
                }
                if (code === null) {
                    effects.exit('texMathFlow')
                    return ok(code)
                }
                return effects.attempt(nonLazyContinuation, beforeNextLine, finishAtEof)(code)
            }
            // Content starts on the same line as opening `$$`
            return firstLineContent(code)
        }

        function firstLineContent(code: Code): State | undefined {
            if (code === null) {
                // Unclosed `$$...` with content on opening line — do not swallow rest of doc.
                return nok(code)
            }
            if (isLineEnding(code)) {
                return effects.attempt(nonLazyContinuation, beforeNextLine, nok)(code)
            }
            if (code === CODE_DOLLAR) {
                return effects.attempt(
                    closingFenceAtEol,
                    finishClosed,
                    // An unescaped `$$` on line 1 followed by non-whitespace text means
                    // this is inline math like `$$a$$ + $$b$$` or `$$a$$ text`, not a block.
                    (nextCode) => {
                        if (nextCode === CODE_DOLLAR) {
                            return checkInlineDoubleDollar(nextCode)
                        }
                        return consumeSingleFirstLineChar(nextCode)
                    }
                )(code)
            }
            return startFirstLineChunk(code)
        }

        function checkInlineDoubleDollar(code: Code): State | undefined {
            // Count consecutive dollars; if >= sizeOpen, it closed inline with trailing text -> nok.
            let count = 0
            return effects.attempt(
                {
                    partial: true,
                    tokenize(eff, okInline, nokInline) {
                        return startCount
                        function startCount(c: Code): State | undefined {
                            if (c !== CODE_DOLLAR) return nokInline(c)
                            eff.enter('texMathFlowFence')
                            return countIt(c)
                        }
                        function countIt(c: Code): State | undefined {
                            if (c === CODE_DOLLAR) {
                                eff.consume(c)
                                count++
                                return countIt
                            }
                            eff.exit('texMathFlowFence')
                            return count >= sizeOpen ? okInline(c) : nokInline(c)
                        }
                    },
                },
                nok,
                consumeSingleFirstLineChar
            )(code)
        }

        function consumeSingleFirstLineChar(code: Code): State | undefined {
            effects.enter('texMathFlowValue')
            effects.consume(code)
            hasNonWhitespace = true
            effects.exit('texMathFlowValue')
            return firstLineContent
        }

        function startFirstLineChunk(code: Code): State | undefined {
            effects.enter('texMathFlowValue')
            return inFirstLineChunk(code)
        }

        function inFirstLineChunk(code: Code): State | undefined {
            if (code === null || isLineEnding(code) || code === CODE_DOLLAR) {
                effects.exit('texMathFlowValue')
                return firstLineContent(code)
            }
            if (code === CODE_BACKSLASH) {
                effects.consume(code)
                hasNonWhitespace = true
                return inFirstLineEscape
            }
            if (!isSpaceOrTab(code)) {
                hasNonWhitespace = true
            }
            effects.consume(code)
            return inFirstLineChunk
        }

        function inFirstLineEscape(code: Code): State | undefined {
            if (code === null || isLineEnding(code)) {
                effects.exit('texMathFlowValue')
                return firstLineContent(code)
            }
            effects.consume(code)
            return inFirstLineChunk
        }

        function beforeNextLine(code: Code): State | undefined {
            return effects.attempt(closingLinePrefixAndFence, finishClosed, beforeContentIndent)(code)
        }

        function beforeContentIndent(code: Code): State | undefined {
            if (initialSize > 0) {
                return consumeSpaces(effects, contentLine, 'linePrefix', initialSize)(code)
            }
            return contentLine(code)
        }

        function contentLine(code: Code): State | undefined {
            if (code === null) {
                return finishAtEof(code)
            }
            if (isLineEnding(code)) {
                return effects.attempt(nonLazyContinuation, beforeNextLine, finishAtEof)(code)
            }
            if (code === CODE_DOLLAR) {
                return effects.attempt(closingFenceAtEol, finishClosed, consumeDollarInContent)(code)
            }
            effects.enter('texMathFlowValue')
            return inContentChunk(code)
        }

        function consumeDollarInContent(code: Code): State | undefined {
            effects.enter('texMathFlowValue')
            effects.consume(code)
            hasNonWhitespace = true
            effects.exit('texMathFlowValue')
            return contentLine
        }

        function inContentChunk(code: Code): State | undefined {
            if (code === null || isLineEnding(code) || code === CODE_DOLLAR) {
                effects.exit('texMathFlowValue')
                return contentLine(code)
            }
            if (code === CODE_BACKSLASH) {
                effects.consume(code)
                hasNonWhitespace = true
                return inContentEscape
            }
            if (!isSpaceOrTab(code)) {
                hasNonWhitespace = true
            }
            effects.consume(code)
            return inContentChunk
        }

        function inContentEscape(code: Code): State | undefined {
            if (code === null || isLineEnding(code)) {
                effects.exit('texMathFlowValue')
                return contentLine(code)
            }
            effects.consume(code)
            return inContentChunk
        }

        function finishClosed(code: Code): State | undefined {
            if (!openedPureFence && !hasNonWhitespace) {
                return nok(code)
            }
            effects.exit('texMathFlow')
            return ok(code)
        }

        function finishAtEof(code: Code): State | undefined {
            if (!openedPureFence) {
                return nok(code)
            }
            effects.exit('texMathFlow')
            return ok(code)
        }
    },
}

// ── Flow construct: \[ ... \] ────────────────────────────────────────────────

const mathFlowBracket: Construct = {
    name: 'texMathFlowBracket',
    concrete: true,
    tokenize(effects, ok, nok) {
        const self = this
        const initialSize = getInitialIndent(self)
        let hasNonWhitespace = false

        const closingBracketAtEol: PartialConstruct = {
            partial: true,
            tokenize(eff, okClose, nokClose) {
                return openSlash

                function openSlash(code: Code): State | undefined {
                    if (code !== CODE_BACKSLASH) return nokClose(code)
                    eff.enter('texMathFlowFence')
                    eff.consume(code)
                    return closeBracket
                }

                function closeBracket(code: Code): State | undefined {
                    if (code !== CODE_RBRACKET) return nokClose(code)
                    eff.consume(code)
                    eff.exit('texMathFlowFence')
                    return consumeSpaces(eff, afterClose, 'whitespace')
                }

                function afterClose(code: Code): State | undefined {
                    if (code === null || isLineEnding(code)) {
                        return okClose(code)
                    }
                    return nokClose(code)
                }
            },
        }

        const closingLinePrefixAndBracket: PartialConstruct = {
            partial: true,
            tokenize(eff, okClose, nokClose) {
                const maxPrefix = isCodeIndentedDisabled(self) ? undefined : 3
                return consumeSpaces(eff, beforeSeq, 'linePrefix', maxPrefix)

                function beforeSeq(code: Code): State | undefined {
                    if (code !== CODE_BACKSLASH) return nokClose(code)
                    return eff.attempt(closingBracketAtEol, okClose, nokClose)(code)
                }
            },
        }

        const inlineClosingBracket: PartialConstruct = {
            partial: true,
            tokenize(eff, okInline, nokInline) {
                return slash
                function slash(code: Code): State | undefined {
                    if (code !== CODE_BACKSLASH) return nokInline(code)
                    eff.enter('texMathFlowFence')
                    eff.consume(code)
                    return rbracket
                }
                function rbracket(code: Code): State | undefined {
                    if (code !== CODE_RBRACKET) return nokInline(code)
                    eff.consume(code)
                    eff.exit('texMathFlowFence')
                    return okInline
                }
            },
        }

        return start

        function start(code: Code): State | undefined {
            if (code !== CODE_BACKSLASH) return nok(code)
            effects.enter('texMathFlow')
            effects.enter('texMathFlowFence')
            effects.consume(code)
            return openBracket
        }

        function openBracket(code: Code): State | undefined {
            if (code !== CODE_LBRACKET) return nok(code)
            effects.consume(code)
            effects.exit('texMathFlowFence')
            return consumeSpaces(effects, afterOpenSpaces, 'whitespace')
        }

        function afterOpenSpaces(code: Code): State | undefined {
            if (code === null) {
                return nok(code)
            }
            if (isLineEnding(code)) {
                return effects.attempt(nonLazyContinuation, beforeNextLine, nok)(code)
            }
            return firstLineContent(code)
        }

        function firstLineContent(code: Code): State | undefined {
            if (code === null) return nok(code)
            if (isLineEnding(code)) {
                return effects.attempt(nonLazyContinuation, beforeNextLine, nok)(code)
            }
            if (code === CODE_BACKSLASH) {
                return effects.attempt(
                    closingBracketAtEol,
                    finishClosed,
                    // If `\]` closes inline with trailing text on line 1 (e.g. `\[a\] text`),
                    // let inline text construct handle it instead of swallowing the line.
                    (c) => effects.attempt(inlineClosingBracket, nok, consumeBackslashPairFirstLine)(c)
                )(code)
            }
            effects.enter('texMathFlowValue')
            return inFirstLineChunk(code)
        }

        function consumeBackslashPairFirstLine(code: Code): State | undefined {
            effects.enter('texMathFlowValue')
            effects.consume(code) // '\'
            hasNonWhitespace = true
            return inFirstLineEscape
        }

        function inFirstLineChunk(code: Code): State | undefined {
            if (code === null || isLineEnding(code) || code === CODE_BACKSLASH) {
                effects.exit('texMathFlowValue')
                return firstLineContent(code)
            }
            if (!isSpaceOrTab(code)) {
                hasNonWhitespace = true
            }
            effects.consume(code)
            return inFirstLineChunk
        }

        function inFirstLineEscape(code: Code): State | undefined {
            if (code === null || isLineEnding(code)) {
                effects.exit('texMathFlowValue')
                return firstLineContent(code)
            }
            effects.consume(code)
            return inFirstLineChunk
        }

        function beforeNextLine(code: Code): State | undefined {
            return effects.attempt(closingLinePrefixAndBracket, finishClosed, beforeContentIndent)(code)
        }

        function beforeContentIndent(code: Code): State | undefined {
            if (initialSize > 0) {
                return consumeSpaces(effects, contentLine, 'linePrefix', initialSize)(code)
            }
            return contentLine(code)
        }

        function contentLine(code: Code): State | undefined {
            if (code === null) return nok(code)
            if (isLineEnding(code)) {
                return effects.attempt(nonLazyContinuation, beforeNextLine, nok)(code)
            }
            if (code === CODE_BACKSLASH) {
                return effects.attempt(closingBracketAtEol, finishClosed, consumeBackslashPairContent)(code)
            }
            effects.enter('texMathFlowValue')
            return inContentChunk(code)
        }

        function consumeBackslashPairContent(code: Code): State | undefined {
            effects.enter('texMathFlowValue')
            effects.consume(code) // '\'
            hasNonWhitespace = true
            return inContentEscape
        }

        function inContentChunk(code: Code): State | undefined {
            if (code === null || isLineEnding(code) || code === CODE_BACKSLASH) {
                effects.exit('texMathFlowValue')
                return contentLine(code)
            }
            if (!isSpaceOrTab(code)) {
                hasNonWhitespace = true
            }
            effects.consume(code)
            return inContentChunk
        }

        function inContentEscape(code: Code): State | undefined {
            if (code === null || isLineEnding(code)) {
                effects.exit('texMathFlowValue')
                return contentLine(code)
            }
            effects.consume(code)
            return inContentChunk
        }

        function finishClosed(code: Code): State | undefined {
            if (!hasNonWhitespace) return nok(code)
            effects.exit('texMathFlow')
            return ok(code)
        }
    },
}

// ── Text construct: \( ... \) and inline \[ ... \] ───────────────────────────

function createBackslashTextConstruct(
    name: string,
    openCode: number,
    closeCode: number,
    containerType: 'texMathText' | 'texMathTextDisplay'
): Construct {
    return {
        name,
        tokenize(effects, ok, nok) {
            let hasNonWhitespace = false

            const closeSeq: PartialConstruct = {
                partial: true,
                tokenize(eff, okClose, nokClose) {
                    return slash
                    function slash(code: Code): State | undefined {
                        if (code !== CODE_BACKSLASH) return nokClose(code)
                        eff.enter('texMathTextSequence')
                        eff.consume(code)
                        return closer
                    }
                    function closer(code: Code): State | undefined {
                        if (code !== closeCode) return nokClose(code)
                        eff.consume(code)
                        eff.exit('texMathTextSequence')
                        return okClose
                    }
                },
            }

            return start

            function start(code: Code): State | undefined {
                if (code !== CODE_BACKSLASH) return nok(code)
                effects.enter(containerType)
                effects.enter('texMathTextSequence')
                effects.consume(code)
                return openDelim
            }

            function openDelim(code: Code): State | undefined {
                if (code !== openCode) return nok(code)
                effects.consume(code)
                effects.exit('texMathTextSequence')
                return body
            }

            function body(code: Code): State | undefined {
                if (code === null) return nok(code)
                if (code === CODE_BACKSLASH) {
                    return effects.attempt(closeSeq, finish, consumeBackslashPair)(code)
                }
                effects.enter('texMathTextValue')
                return chunk(code)
            }

            function consumeBackslashPair(code: Code): State | undefined {
                effects.enter('texMathTextValue')
                effects.consume(code)
                hasNonWhitespace = true
                return afterBackslash
            }

            function afterBackslash(code: Code): State | undefined {
                if (code === null) {
                    effects.exit('texMathTextValue')
                    return nok(code)
                }
                effects.consume(code)
                return chunk
            }

            function chunk(code: Code): State | undefined {
                if (code === null || code === CODE_BACKSLASH) {
                    effects.exit('texMathTextValue')
                    return body(code)
                }
                if (!isSpaceOrTab(code) && !isLineEnding(code)) {
                    hasNonWhitespace = true
                }
                effects.consume(code)
                return chunk
            }

            function finish(code: Code): State | undefined {
                if (!hasNonWhitespace) return nok(code)
                effects.exit(containerType)
                return ok(code)
            }
        },
    }
}

const mathTextBackslash = createBackslashTextConstruct(
    'texMathTextParen',
    CODE_LPAREN,
    CODE_RPAREN,
    'texMathText'
)

const mathTextBracketDisplay = createBackslashTextConstruct(
    'texMathTextBracketDisplay',
    CODE_LBRACKET,
    CODE_RBRACKET,
    'texMathTextDisplay'
)

// ── Text construct: $$ ... $$ and currency/shell-safe $ ... $ ────────────────

const mathTextDollar: Construct = {
    name: 'texMathTextDollar',
    previous(code) {
        // Don't re-enter on a subsequent `$` unless the previous one was escaped (`\$`).
        if (code === CODE_DOLLAR) {
            const last = this.events[this.events.length - 1]
            return last?.[1]?.type === 'characterEscape'
        }
        return true
    },
    tokenize(effects, ok, nok) {
        const prev = this.previous
        let sizeOpen = 0
        let hasNonWhitespace = false
        let lastCode: Code = null
        let closeCount = 0

        return start

        function start(code: Code): State | undefined {
            if (code !== CODE_DOLLAR) return nok(code)
            effects.enter('texMathText')
            effects.enter('texMathTextSequence')
            return sequenceOpen(code)
        }

        function sequenceOpen(code: Code): State | undefined {
            if (code === CODE_DOLLAR) {
                effects.consume(code)
                sizeOpen++
                return sequenceOpen
            }
            effects.exit('texMathTextSequence')

            if (sizeOpen === 1) {
                // Reject `USD$100`, `50$`, `foo$bar$` (ASCII alphanumeric immediately before `$`).
                if (isAsciiAlphanumeric(prev)) {
                    return nok(code)
                }
                // Opening single `$` must be immediately followed by a non-space, non-EOL char.
                if (code === null || isSpaceOrTab(code) || isLineEnding(code)) {
                    return nok(code)
                }
                return singleBody(code)
            }

            // Double (or more) dollar inline math: `$$ ... $$`
            if (code === null) return nok(code)
            return multiBody(code)
        }

        // ── Single-dollar `$...$` ────────────────────────────────────────────

        function singleBody(code: Code): State | undefined {
            if (code === null || isLineEnding(code)) {
                return nok(code)
            }
            if (code === CODE_DOLLAR) {
                // Closing `$` cannot follow whitespace; abort immediately so a real
                // formula later on the line (e.g. "costs $5 and $x = 1$") still parses.
                if (!hasNonWhitespace || isSpaceOrTab(lastCode)) {
                    return nok(code)
                }
                effects.enter('texMathTextSequence')
                effects.consume(code)
                effects.exit('texMathTextSequence')
                return afterSingleClose
            }
            effects.enter('texMathTextValue')
            return singleChunk(code)
        }

        function singleChunk(code: Code): State | undefined {
            if (code === null || isLineEnding(code) || code === CODE_DOLLAR) {
                effects.exit('texMathTextValue')
                return singleBody(code)
            }
            if (code === CODE_BACKSLASH) {
                effects.consume(code)
                hasNonWhitespace = true
                lastCode = code
                return singleEscape
            }
            if (!isSpaceOrTab(code)) {
                hasNonWhitespace = true
            }
            lastCode = code
            effects.consume(code)
            return singleChunk
        }

        function singleEscape(code: Code): State | undefined {
            if (code === null || isLineEnding(code)) {
                effects.exit('texMathTextValue')
                return nok(code)
            }
            lastCode = code
            effects.consume(code)
            return singleChunk
        }

        function afterSingleClose(code: Code): State | undefined {
            // Closing `$` cannot be immediately followed by `$`, ASCII alphanumeric
            // (`$5-$10`, `$HOME/$USER`, `$A=$B`), or `{` (`${A}/${B}`).
            if (code === CODE_DOLLAR || code === CODE_LBRACE || isAsciiAlphanumeric(code)) {
                return nok(code)
            }
            effects.exit('texMathText')
            return ok(code)
        }

        // ── Multi-dollar `$$...$$` ───────────────────────────────────────────

        function multiBody(code: Code): State | undefined {
            if (code === null) return nok(code)
            if (code === CODE_DOLLAR) {
                closeCount = 0
                effects.enter('texMathTextSequence')
                return multiCloseSeq(code)
            }
            effects.enter('texMathTextValue')
            return multiChunk(code)
        }

        function multiChunk(code: Code): State | undefined {
            if (code === null || code === CODE_DOLLAR) {
                effects.exit('texMathTextValue')
                return multiBody(code)
            }
            if (code === CODE_BACKSLASH) {
                effects.consume(code)
                hasNonWhitespace = true
                return multiEscape
            }
            if (!isSpaceOrTab(code) && !isLineEnding(code)) {
                hasNonWhitespace = true
            }
            effects.consume(code)
            return multiChunk
        }

        function multiEscape(code: Code): State | undefined {
            if (code === null) {
                effects.exit('texMathTextValue')
                return nok(code)
            }
            effects.consume(code)
            return multiChunk
        }

        function multiCloseSeq(code: Code): State | undefined {
            if (code === CODE_DOLLAR) {
                effects.consume(code)
                closeCount++
                return multiCloseSeq
            }
            if (closeCount === sizeOpen) {
                if (!hasNonWhitespace) return nok(code)
                effects.exit('texMathTextSequence')
                effects.exit('texMathText')
                return ok(code)
            }
            return nok(code)
        }
    },
}

// ── MDAST fromMarkdown extension ─────────────────────────────────────────────

function createFromMarkdownExtension() {
    function enterTexMathFlow(this: CompileContext, token: Token) {
        const code: HastElement = {
            type: 'element',
            tagName: 'code',
            properties: { className: ['language-math', 'math-display'] },
            children: [],
        }
        this.enter(
            {
                type: 'math',
                meta: null,
                value: '',
                data: { hName: 'pre', hChildren: [code] },
            },
            token
        )
        this.buffer()
    }

    function exitTexMathFlow(this: CompileContext, token: Token) {
        const value = this.resume().replace(/^(?:\r?\n|\r)+|(?:\r?\n|\r)+$/g, '').trim()
        const node = this.stack[this.stack.length - 1]
        this.exit(token)
        node.value = value
        const hChildren = node.data?.hChildren as ElementContent[] | undefined
        const code = hChildren?.[0] as HastElement | undefined
        if (code) {
            code.children.push({ type: 'text', value })
        }
    }

    function enterTexMathText(this: CompileContext, token: Token) {
        this.enter(
            {
                type: 'inlineMath',
                value: '',
                data: {
                    hName: 'code',
                    hProperties: { className: ['language-math', 'math-inline'] },
                    hChildren: [],
                },
            },
            token
        )
        this.buffer()
    }

    function enterTexMathTextDisplay(this: CompileContext, token: Token) {
        this.enter(
            {
                type: 'inlineMath',
                value: '',
                data: {
                    hName: 'code',
                    hProperties: { className: ['language-math', 'math-display'] },
                    hChildren: [],
                },
            },
            token
        )
        this.buffer()
    }

    function exitTexMathText(this: CompileContext, token: Token) {
        const value = this.resume().trim()
        const node = this.stack[this.stack.length - 1]
        this.exit(token)
        node.value = value
        const hChildren = node.data?.hChildren as ElementContent[] | undefined
        if (hChildren) {
            hChildren.push({ type: 'text', value })
        }
    }

    function exitTexMathData(this: CompileContext, token: Token) {
        this.config.enter.data.call(this, token)
        this.config.exit.data.call(this, token)
    }

    return {
        enter: {
            texMathFlow: enterTexMathFlow,
            texMathText: enterTexMathText,
            texMathTextDisplay: enterTexMathTextDisplay,
        },
        exit: {
            texMathFlow: exitTexMathFlow,
            texMathFlowValue: exitTexMathData,
            texMathFlowLineEnding: exitTexMathData,
            texMathText: exitTexMathText,
            texMathTextDisplay: exitTexMathText,
            texMathTextValue: exitTexMathData,
        },
    }
}

// ── Remark plugin ────────────────────────────────────────────────────────────

export default function remarkTexMath(this: unknown) {
    const processor = this as { data(key?: string, value?: unknown): Record<string, unknown> }
    const data = processor.data()
    const micromarkExtensions = (data.micromarkExtensions ?? (data.micromarkExtensions = [])) as unknown[]
    const fromMarkdownExtensions = (data.fromMarkdownExtensions ?? (data.fromMarkdownExtensions = [])) as unknown[]

    micromarkExtensions.push({
        flow: {
            [CODE_DOLLAR]: mathFlowDollar,
            [CODE_BACKSLASH]: mathFlowBracket,
        },
        text: {
            [CODE_DOLLAR]: mathTextDollar,
            [CODE_BACKSLASH]: [mathTextBackslash, mathTextBracketDisplay],
        },
    })
    fromMarkdownExtensions.push(createFromMarkdownExtension())
}
