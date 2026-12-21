import type { DeployScope } from '@hapi/protocol'

/**
 * What a deploy may not do by itself (design §4.5). A change touching any of
 * these paths gets its pull request and nothing more: a person reviews it and
 * deploys it by hand. This file is on its own list, and the list is read from
 * the live binary, never from the code being deployed.
 */
export const NEVER_AUTO: ReadonlyArray<{ pattern: string; reason: string }> = [
    { pattern: 'hub/src/store/**', reason: '数据库结构' },
    { pattern: 'hub/src/web/middleware/auth.ts', reason: '鉴权' },
    { pattern: 'hub/src/config/cliApiToken.ts', reason: '鉴权' },
    { pattern: 'hub/src/config/jwtSecret.ts', reason: '鉴权' },
    { pattern: 'hub/src/config/ownerId.ts', reason: '鉴权' },
    { pattern: 'hub/src/socket/socketOrigin.ts', reason: '鉴权' },
    { pattern: 'cli/src/api/auth.ts', reason: '鉴权' },
    { pattern: 'hub/src/notifications/notificationScope.ts', reason: '权限判断' },
    { pattern: 'hub/src/web/routes/workspaceScope.ts', reason: '权限判断' },
    { pattern: 'hub/src/gitHost/**', reason: '凭据' },
    { pattern: 'hub/src/config/providerCredentials.ts', reason: '凭据' },
    { pattern: 'hub/src/config/vapidKeys.ts', reason: '凭据' },
    { pattern: 'cli/src/runner/worktree.ts', reason: '会删文件' },
    { pattern: 'hub/src/sync/taskWorktree.ts', reason: '会删文件' },
    { pattern: 'hub/src/deploy/**', reason: '部署流水线' },
    { pattern: 'hub/src/bugReports/**', reason: 'bug 流水线' },
    { pattern: 'hub/src/web/routes/bugReports.ts', reason: 'bug 流水线' },
    { pattern: 'hub/src/web/routes/cliBugfix.ts', reason: 'bug 流水线' },
    { pattern: 'hub/src/web/routes/deploys.ts', reason: '部署流水线' },
    { pattern: 'cli/src/sandbox/**', reason: '沙箱' },
    { pattern: 'cli/src/claude/utils/bugfixTools.ts', reason: 'bug 流水线' },
    { pattern: 'cli/src/commands/deployRun.ts', reason: '部署流水线' },
    { pattern: 'cli/scripts/**', reason: '构建脚本' },
    { pattern: 'docs/bugfix-template.md', reason: 'bug 流水线' },
    { pattern: '.github/**', reason: 'CI' },
    { pattern: '**/package.json', reason: '依赖' },
    { pattern: 'bun.lock', reason: '依赖' },
    { pattern: 'shared/src/schemas.ts', reason: '持久化的数据格式' },
    { pattern: 'shared/src/task.ts', reason: '持久化的数据格式' },
    { pattern: 'shared/src/bugReport.ts', reason: '持久化的数据格式' },
    { pattern: 'shared/src/deploy.ts', reason: '持久化的数据格式' }
]

export const MAX_CHANGED_FILES = 50
export const MAX_CHANGED_LINES = 2000

function globToRegExp(glob: string): RegExp {
    let source = ''
    for (let i = 0; i < glob.length; i++) {
        const char = glob[i]
        if (char === '*' && glob[i + 1] === '*') {
            // `**/` matches zero or more directories; a trailing `**` anything.
            if (glob[i + 2] === '/') {
                source += '(?:.*/)?'
                i += 2
            } else {
                source += '.*'
                i += 1
            }
        } else if (char === '*') {
            source += '[^/]*'
        } else {
            source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        }
    }
    return new RegExp(`^${source}$`)
}

const NEVER_AUTO_PATTERNS = NEVER_AUTO.map((entry) => ({ ...entry, regex: globToRegExp(entry.pattern) }))

export function neverAutoHits(paths: string[]): Array<{ path: string; reason: string }> {
    const hits: Array<{ path: string; reason: string }> = []
    for (const path of paths) {
        const hit = NEVER_AUTO_PATTERNS.find((entry) => entry.regex.test(path))
        if (hit) hits.push({ path, reason: hit.reason })
    }
    return hits
}

/** The widest program a change reaches (design §4.2 item 4). */
export function deployScope(paths: string[]): DeployScope {
    if (paths.some((path) => path.startsWith('cli/') || path.startsWith('shared/'))) return 'cli'
    if (paths.some((path) => path.startsWith('hub/'))) return 'hub'
    return 'web'
}

/** `git diff --numstat` lines; binary files count as one changed line. */
export function sizeProblem(numstat: string): string | null {
    const rows = numstat.split('\n').map((line) => line.trim()).filter(Boolean)
    let lines = 0
    for (const row of rows) {
        const [added, removed] = row.split('\t')
        lines += (Number(added) || 1) + (Number(removed) || 0)
    }
    if (rows.length > MAX_CHANGED_FILES) return `改了 ${rows.length} 个文件（上限 ${MAX_CHANGED_FILES}）`
    if (lines > MAX_CHANGED_LINES) return `改了 ${lines} 行（上限 ${MAX_CHANGED_LINES}）`
    return null
}

const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
    { name: '私钥', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: 'GitHub token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/ },
    { name: 'API key', regex: /\bsk-(?:ant-)?[A-Za-z0-9_-]{24,}/ },
    { name: 'AWS key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'Slack token', regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
    { name: 'JWT', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ }
]

/**
 * Added lines that look like a secret or carry something private (design
 * §4.2 item 7): `sensitive` holds this machine's home directory and the
 * reporters' names.
 */
export function scanAddedLines(unifiedDiff: string, sensitive: string[]): string[] {
    const findings: string[] = []
    // Two Chinese characters are a name; two Latin letters ("lr") match everywhere.
    const needles = sensitive.map((value) => value.trim()).filter((value) => value.length >= (/^[\x00-\x7f]*$/.test(value) ? 3 : 2))
    let file = ''
    for (const line of unifiedDiff.split('\n')) {
        if (line.startsWith('+++ ')) {
            file = line.slice(4).replace(/^b\//, '')
            continue
        }
        if (!line.startsWith('+')) continue
        const text = line.slice(1)
        for (const pattern of SECRET_PATTERNS) {
            if (pattern.regex.test(text)) findings.push(`${file}：像是${pattern.name}`)
        }
        for (const needle of needles) {
            if (text.includes(needle)) findings.push(`${file}：含有「${needle.length > 12 ? `${needle.slice(0, 12)}…` : needle}」`)
        }
        if (findings.length >= 10) break
    }
    return [...new Set(findings)]
}

/** Design §4.4: clearly more errors than before, e.g. 3x and over 20. */
export function errorSpike(before: number, after: number): boolean {
    return after > 20 && after > before * 3
}

/** Lines of a hub log that count as errors. */
export function countErrorLines(log: string): number {
    return log.split('\n').filter((line) => /\berror\b/i.test(line)).length
}

/** Test files the reproduce gate runs; everything else is "the fix". */
export function isTestFile(path: string): boolean {
    return /\.test\.(?:ts|tsx|js|mjs)$/.test(path)
}
