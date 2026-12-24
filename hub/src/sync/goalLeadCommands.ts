import { posix } from 'node:path'

/**
 * Which shell commands a goal's lead may approve on a card.
 *
 * The design gives the lead "edit files in the card's worktree, run tests,
 * read" — a short list of commands, each with only the options named here.
 * Anything else, any option not listed (attached values included, such as
 * `-F/path`), chaining, redirection or a path outside the worktree stays the
 * owner's. A false "no" costs one tap from the owner; a false "yes" could
 * cost much more. Not a sandbox: an approved test run executes the card's own
 * code, which the design accepts.
 */

type Token = { text: string; quoted: boolean }

/** Split like a shell would, or null when the command chains, redirects or substitutes. */
export function tokenise(command: string): Token[] | null {
    const tokens: Token[] = []
    let current = ''
    let quoted = false
    let started = false
    let quote: '"' | "'" | null = null
    for (const char of command) {
        if (quote) {
            if (char === quote) {
                quote = null
                continue
            }
            if (quote === '"' && (char === '$' || char === '`' || char === '\\')) return null
            current += char
            continue
        }
        if (char === '"' || char === "'") {
            quote = char
            quoted = true
            started = true
            continue
        }
        if (char === ' ' || char === '\t') {
            if (started) tokens.push({ text: current, quoted })
            current = ''
            quoted = false
            started = false
            continue
        }
        if (';&|<>`$\\\n\r(){}*?!#~'.includes(char)) return null
        current += char
        started = true
    }
    if (quote) return null
    if (started) tokens.push({ text: current, quoted })
    return tokens
}

/**
 * Options a command may carry. `flags` stand alone; `values` take the next
 * word, checked by its kind: a number, free text (a commit message, a test
 * filter), or one fixed word.
 */
type Spec = {
    flags?: readonly string[]
    values?: Readonly<Record<string, 'number' | 'text' | readonly string[]>>
    /** Leading words that must match exactly, e.g. `['run', 'test']`. */
    words?: readonly string[]
    /** Plain arguments (paths, revisions, patterns) allowed after the options. */
    args?: boolean
}

const SPECS: Record<string, readonly Spec[]> = {
    ls: [{ flags: ['-l', '-a', '-la', '-al', '-R', '-1', '-h', '-lh'], args: true }],
    cat: [{ flags: ['-n'], args: true }],
    head: [{ values: { '-n': 'number' }, args: true }],
    tail: [{ values: { '-n': 'number' }, args: true }],
    wc: [{ flags: ['-l', '-w', '-c'], args: true }],
    pwd: [{}],
    grep: [{ flags: ['-n', '-r', '-R', '-i', '-l', '-c', '-w', '-E', '-F', '-v', '-H', '-rn', '-ri', '-rni', '-in'], args: true }],
    rg: [{ flags: ['-n', '-i', '-l', '-c', '-w', '-F', '--files'], args: true }],
    git: [
        { words: ['status'], flags: ['--short', '-s', '--porcelain', '-b'] },
        { words: ['diff'], flags: ['--stat', '--name-only', '--name-status', '--cached', '--staged'], args: true },
        { words: ['log'], flags: ['--oneline', '--stat'], values: { '-n': 'number' }, args: true },
        { words: ['show'], flags: ['--stat', '--name-only'], args: true },
        { words: ['add'], flags: ['-A', '--all', '-u'], args: true },
        { words: ['commit'], flags: ['-a'], values: { '-m': 'text' } },
        { words: ['rev-parse'], flags: ['--abbrev-ref', '--short'], args: true },
        { words: ['ls-files'], args: true }
    ],
    pytest: [{ flags: ['-q', '-v', '-x', '-s'], values: { '-k': 'text' }, args: true }],
    python: [{ words: ['-m', 'pytest'], flags: ['-q', '-v', '-x', '-s'], values: { '-k': 'text' }, args: true }, { words: ['-m', 'unittest'], args: true }],
    python3: [{ words: ['-m', 'pytest'], flags: ['-q', '-v', '-x', '-s'], values: { '-k': 'text' }, args: true }, { words: ['-m', 'unittest'], args: true }],
    npm: [{ words: ['test'] }, { words: ['run', 'test'] }],
    pnpm: [{ words: ['test'] }, { words: ['run', 'test'] }],
    yarn: [{ words: ['test'] }, { words: ['run', 'test'] }],
    bun: [{ words: ['test'], args: true }, { words: ['run', 'test'] }],
    npx: [{ words: ['vitest', 'run'], args: true }, { words: ['jest'], args: true }],
    bunx: [{ words: ['vitest', 'run'], args: true }],
    go: [{ words: ['test'], args: true }],
    cargo: [{ words: ['test'] }],
    make: [{ words: ['test'] }]
}

function staysInside(arg: string, worktree: string): boolean {
    const root = worktree.endsWith('/') ? worktree.slice(0, -1) : worktree
    const resolved = posix.resolve(root, arg)
    return resolved === root || resolved.startsWith(`${root}/`)
}

function matches(words: string[], spec: Spec, worktree: string): boolean {
    const fixed = spec.words ?? []
    if (fixed.some((word, index) => words[index] !== word)) return false
    for (let index = fixed.length; index < words.length; index += 1) {
        const word = words[index]
        if (word.startsWith('-')) {
            if (spec.flags?.includes(word)) continue
            const kind = spec.values?.[word]
            if (!kind) return false
            const value = words[index + 1]
            if (value === undefined) return false
            if (kind === 'number' && !/^\d+$/.test(value)) return false
            if (Array.isArray(kind) && !kind.includes(value)) return false
            index += 1
            continue
        }
        if (!spec.args || !staysInside(word, worktree)) return false
    }
    return true
}

/** `uv run --offline --no-project --with pytest <pytest command>`: only pytest, only from the local cache. */
function uvPytest(words: string[], worktree: string): boolean {
    if (words[0] !== 'run') return false
    let index = 1
    let offline = false
    while (index < words.length && words[index].startsWith('-')) {
        const option = words[index]
        if (option === '--offline') offline = true
        else if (option === '--with' && words[index + 1] === 'pytest') index += 1
        else if (option !== '--no-project') return false
        index += 1
    }
    const rest = words.slice(index)
    const runner = rest[0]
    if (!offline || (runner !== 'pytest' && runner !== 'python' && runner !== 'python3')) return false
    return SPECS[runner].some((spec) => matches(rest.slice(1), spec, worktree))
}

/** May the lead approve this Bash command on a card running in `worktree`? */
export function leadMayRunCommand(command: string, worktree: string | null): boolean {
    if (!worktree) return false
    const tokens = tokenise(command.trim())
    if (!tokens || tokens.length === 0) return false
    const [head, ...rest] = tokens.map((token) => token.text)
    if (head === 'uv') return uvPytest(rest, worktree)
    const specs = SPECS[head]
    if (!specs) return false
    return specs.some((spec) => matches(rest, spec, worktree))
}
