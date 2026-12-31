import ts from 'typescript'

export type FunctionMetricKind = 'lines' | 'branches' | 'params'

export interface FunctionMetrics {
    readonly file: string
    readonly name: string | null
    readonly line: number
    readonly lines: number
    readonly branches: number
    readonly params: number
    readonly exempt: boolean
    readonly text: string
}

export interface FunctionGrowthViolation {
    readonly file: string
    readonly line: number
    readonly name: string | null
    readonly metric: FunctionMetricKind
    readonly size: number
    readonly was: number
    readonly cap: number
    readonly allowance: number
    readonly message: string
}

interface MetricRule {
    readonly kind: FunctionMetricKind
    readonly cap: number
    readonly allowance: number
    readonly poolFreed: boolean
    readonly pick: (fn: FunctionMetrics) => number
    readonly describe: (size: number) => string
    readonly advice: string
}

export const FUNCTION_GROWTH_RULES: readonly MetricRule[] = [
    {
        kind: 'lines',
        cap: 200,
        allowance: 25,
        poolFreed: true,
        pick: (fn) => fn.lines,
        describe: (size) => `is ${size} code lines`,
        advice: 'Keep new functions <= 200 code lines (existing oversized functions may grow by at most 25). Extract a helper or component.'
    },
    {
        kind: 'branches',
        cap: 40,
        allowance: 5,
        poolFreed: true,
        pick: (fn) => fn.branches,
        describe: (size) => `has ${size} branches`,
        advice: 'Keep new functions <= 40 branches (existing oversized functions may gain at most 5). Extract helpers or use a lookup table.'
    },
    {
        kind: 'params',
        cap: 7,
        allowance: 1,
        poolFreed: false,
        pick: (fn) => fn.params,
        describe: (size) => `has ${size} parameters`,
        advice: 'Keep new functions <= 7 parameters (existing oversized functions may add at most 1). Pass a typed options object instead.'
    }
]

const EXEMPT_COMMENT_RE = /function-growth-ok:\s*\S+/
const TEST_OR_GENERATED_FILE_RE =
    /\.(?:test|spec)\.tsx?$|\.d\.ts$|(?:^|\/)(?:e2e|fixtures|__fixtures__)\/|embeddedAssets\.(?:generated|bun)\.ts$/

export function isFunctionGrowthTarget(relPath: string): boolean {
    if (!/\.(?:ts|tsx)$/.test(relPath)) return false
    return !TEST_OR_GENERATED_FILE_RE.test(relPath)
}

function scriptKindForFile(filePath: string): ts.ScriptKind {
    return filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
}

function countCodeLines(sourceFile: ts.SourceFile, node: ts.Node): number {
    const start = node.getStart(sourceFile)
    const end = node.getEnd()
    const slice = sourceFile.text.slice(start, end)
    const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        true,
        sourceFile.languageVariant,
        slice
    )
    const lines = new Set<number>()
    let token = scanner.scan()
    while (token !== ts.SyntaxKind.EndOfFileToken) {
        const tokenStart = start + scanner.getTokenPos()
        const tokenEnd = Math.max(tokenStart, start + scanner.getTextPos() - 1)
        const startLine = sourceFile.getLineAndCharacterOfPosition(tokenStart).line
        const endLine = sourceFile.getLineAndCharacterOfPosition(tokenEnd).line
        for (let line = startLine; line <= endLine; line += 1) {
            lines.add(line)
        }
        token = scanner.scan()
    }
    return lines.size
}

const LOGICAL_BRANCH_OPS = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.AmpersandAmpersandToken,
    ts.SyntaxKind.BarBarToken,
    ts.SyntaxKind.QuestionQuestionToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken
])

function countDirectBranches(fn: ts.FunctionLikeDeclaration): number {
    let branches = 0

    const visit = (node: ts.Node): void => {
        if (node !== fn && ts.isFunctionLike(node)) {
            return
        }
        switch (node.kind) {
            case ts.SyntaxKind.IfStatement:
            case ts.SyntaxKind.ForStatement:
            case ts.SyntaxKind.ForInStatement:
            case ts.SyntaxKind.ForOfStatement:
            case ts.SyntaxKind.WhileStatement:
            case ts.SyntaxKind.DoStatement:
            case ts.SyntaxKind.CaseClause:
            case ts.SyntaxKind.CatchClause:
            case ts.SyntaxKind.ConditionalExpression:
                branches += 1
                break
            case ts.SyntaxKind.BinaryExpression: {
                const binary = node as ts.BinaryExpression
                if (LOGICAL_BRANCH_OPS.has(binary.operatorToken.kind)) {
                    branches += 1
                }
                break
            }
            case ts.SyntaxKind.PropertyAccessExpression:
            case ts.SyntaxKind.ElementAccessExpression:
            case ts.SyntaxKind.CallExpression: {
                const optionalNode = node as
                    | ts.PropertyAccessExpression
                    | ts.ElementAccessExpression
                    | ts.CallExpression
                if (optionalNode.questionDotToken) {
                    branches += 1
                }
                break
            }
            case ts.SyntaxKind.Parameter:
            case ts.SyntaxKind.BindingElement: {
                const paramOrBinding = node as ts.ParameterDeclaration | ts.BindingElement
                if (paramOrBinding.initializer) {
                    branches += 1
                }
                break
            }
            default:
                break
        }
        ts.forEachChild(node, visit)
    }

    for (const param of fn.parameters) {
        visit(param)
    }
    if (fn.body) {
        visit(fn.body)
    }
    return branches
}

function countParams(fn: ts.FunctionLikeDeclaration): number {
    let count = 0
    for (const param of fn.parameters) {
        if (ts.isIdentifier(param.name) && param.name.text === 'this') {
            continue
        }
        count += 1
    }
    return count
}

function enclosingClassName(node: ts.Node): string | null {
    let current = node.parent
    while (current) {
        if ((ts.isClassDeclaration(current) || ts.isClassExpression(current)) && current.name) {
            return current.name.text
        }
        current = current.parent
    }
    return null
}

function propertyNameText(name: ts.PropertyName | undefined): string | null {
    if (!name) return null
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text
    }
    if (ts.isPrivateIdentifier(name)) {
        return name.text
    }
    return null
}

function resolveFunctionName(node: ts.FunctionLikeDeclaration): string | null {
    if (ts.isConstructorDeclaration(node)) {
        const cls = enclosingClassName(node)
        return cls ? `${cls}.constructor` : 'constructor'
    }
    if (
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
    ) {
        const memberName = propertyNameText(node.name)
        const cls = enclosingClassName(node)
        if (!memberName) return null
        return cls ? `${cls}.${memberName}` : memberName
    }
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
        return node.name.text
    }

    // Walk up wrapper calls (e.g. memo(...), forwardRef(...), useCallback(...)) to find assigned variable/property name.
    let current: ts.Node = node
    while (current.parent) {
        const parent = current.parent
        if (ts.isCallExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) {
            current = parent
            continue
        }
        if (ts.isVariableDeclaration(parent) && parent.initializer === current && ts.isIdentifier(parent.name)) {
            return parent.name.text
        }
        if (ts.isPropertyAssignment(parent) && parent.initializer === current) {
            return propertyNameText(parent.name)
        }
        if (ts.isPropertyDeclaration(parent) && parent.initializer === current) {
            const memberName = propertyNameText(parent.name)
            const cls = enclosingClassName(parent)
            if (!memberName) return null
            return cls ? `${cls}.${memberName}` : memberName
        }
        if (
            ts.isBinaryExpression(parent) &&
            parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            parent.right === current
        ) {
            if (ts.isIdentifier(parent.left)) return parent.left.text
            if (ts.isPropertyAccessExpression(parent.left)) return parent.left.name.text
        }
        break
    }
    return null
}

function commentOwnerNode(node: ts.FunctionLikeDeclaration): ts.Node {
    let current: ts.Node = node
    while (current.parent) {
        const parent = current.parent
        if (
            ts.isCallExpression(parent) ||
            ts.isParenthesizedExpression(parent) ||
            ts.isAsExpression(parent) ||
            ts.isSatisfiesExpression(parent) ||
            ts.isVariableDeclaration(parent) ||
            ts.isVariableDeclarationList(parent)
        ) {
            current = parent
            continue
        }
        if (ts.isVariableStatement(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
            return parent
        }
        break
    }
    return current
}

function hasExemptComment(sourceFile: ts.SourceFile, node: ts.FunctionLikeDeclaration): boolean {
    const checkLines = new Set<number>()
    const owner = commentOwnerNode(node)
    for (const target of [node, owner]) {
        const pos = target.getStart(sourceFile)
        const line = sourceFile.getLineAndCharacterOfPosition(pos).line
        checkLines.add(line)
        if (line > 0) checkLines.add(line - 1)
        const leading = ts.getLeadingCommentRanges(sourceFile.text, target.getFullStart()) ?? []
        for (const range of leading) {
            if (EXEMPT_COMMENT_RE.test(sourceFile.text.slice(range.pos, range.end))) {
                return true
            }
        }
    }
    const allLines = sourceFile.text.split(/\r?\n/)
    for (const lineIdx of checkLines) {
        const lineText = allLines[lineIdx]
        if (lineText && EXEMPT_COMMENT_RE.test(lineText)) {
            return true
        }
    }
    return false
}

export function extractFileFunctions(file: string, source: string): FunctionMetrics[] {
    const sourceFile = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        scriptKindForFile(file)
    )
    const functions: FunctionMetrics[] = []

    const visit = (node: ts.Node): void => {
        if (
            (ts.isFunctionDeclaration(node) ||
                ts.isMethodDeclaration(node) ||
                ts.isConstructorDeclaration(node) ||
                ts.isGetAccessorDeclaration(node) ||
                ts.isSetAccessorDeclaration(node) ||
                ts.isFunctionExpression(node) ||
                ts.isArrowFunction(node)) &&
            node.body
        ) {
            const start = node.getStart(sourceFile)
            const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1
            functions.push({
                file,
                name: resolveFunctionName(node),
                line,
                lines: countCodeLines(sourceFile, node),
                branches: countDirectBranches(node),
                params: countParams(node),
                exempt: hasExemptComment(sourceFile, node),
                text: sourceFile.text.slice(start, node.getEnd()).replaceAll('\r\n', '\n')
            })
        }
        ts.forEachChild(node, visit)
    }

    visit(sourceFile)
    return functions
}

interface SizedFunction {
    readonly fn: FunctionMetrics
    readonly size: number
}

function dropUntouched(before: readonly SizedFunction[], now: readonly SizedFunction[]): {
    earlier: SizedFunction[]
    edited: SizedFunction[]
} {
    const earlier = [...before]
    const edited = now.filter((item) => {
        const index = earlier.findIndex((prev) => prev.fn.text === item.fn.text)
        if (index !== -1) {
            earlier.splice(index, 1)
            return false
        }
        return true
    })
    return { earlier, edited }
}

function pairByName(
    earlier: readonly SizedFunction[],
    edited: readonly SizedFunction[],
    nearCap: number
): {
    paired: Array<SizedFunction & { was: number }>
    gone: SizedFunction[]
} {
    const bySizeDesc = (a: SizedFunction, b: SizedFunction) => b.size - a.size
    const pools = new Map<string | null, SizedFunction[]>()
    for (const item of [...earlier].filter((e) => e.fn.name || e.size > nearCap).sort(bySizeDesc)) {
        const key = item.fn.name
        const list = pools.get(key)
        if (list) list.push(item)
        else pools.set(key, [item])
    }
    const paired = [...edited].sort(bySizeDesc).map((item) => {
        const match = pools.get(item.fn.name)?.shift()
        return { ...item, was: match?.size ?? 0 }
    })
    const gone: SizedFunction[] = []
    for (const remaining of pools.values()) {
        gone.push(...remaining)
    }
    return { paired, gone }
}

export function compareFileFunctionGrowth(
    file: string,
    baseSource: string | null,
    headSource: string
): FunctionGrowthViolation[] {
    const headFunctions = extractFileFunctions(file, headSource)
    const hasOverCapCandidate = headFunctions.some((fn) =>
        !fn.exempt && FUNCTION_GROWTH_RULES.some((rule) => rule.pick(fn) > rule.cap)
    )
    if (!hasOverCapCandidate) {
        return []
    }

    const baseFunctions = baseSource === null ? [] : extractFileFunctions(file, baseSource)
    const violations: FunctionGrowthViolation[] = []

    for (const rule of FUNCTION_GROWTH_RULES) {
        const before: SizedFunction[] = baseFunctions.map((fn) => ({ fn, size: rule.pick(fn) }))
        const now: SizedFunction[] = headFunctions.map((fn) => ({ fn, size: rule.pick(fn) }))
        const nearCap = rule.cap - rule.allowance
        const { earlier, edited } = dropUntouched(before, now)
        const { paired, gone } = pairByName(earlier, edited, nearCap)

        let freed = 0
        if (rule.poolFreed) {
            for (const item of paired) {
                if (item.was > nearCap && item.size < item.was) {
                    freed += item.was - item.size
                }
            }
            for (const item of gone) {
                if (item.size > nearCap) {
                    freed += item.size
                }
            }
        }

        for (const item of paired) {
            if (item.fn.exempt) continue
            const growth = item.size - item.was
            if (item.size <= rule.cap || growth <= rule.allowance) {
                continue
            }
            if (rule.poolFreed && growth <= freed + rule.allowance) {
                freed -= growth
                continue
            }
            const label = item.fn.name ? `\`${item.fn.name}\`` : 'Anonymous function'
            const history = item.was > 0 ? `was ${item.was}` : 'new in this change'
            violations.push({
                file,
                line: item.fn.line,
                name: item.fn.name,
                metric: rule.kind,
                size: item.size,
                was: item.was,
                cap: rule.cap,
                allowance: rule.allowance,
                message: `${file}:${item.fn.line} ${label} ${rule.describe(item.size)} (${history}). ${rule.advice} Exempt with \`// function-growth-ok: <reason>\`.`
            })
        }
    }

    return violations.sort((a, b) => a.line - b.line || a.metric.localeCompare(b.metric))
}
