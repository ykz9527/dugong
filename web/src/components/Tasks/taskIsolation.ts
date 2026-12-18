import type { TaskSummary } from '@hapi/protocol'

export type TaskIsolationMode = 'simple' | 'worktree'

export type IsolationRecommendationReason =
    | 'notGitRepo'
    | 'remembered'
    | 'concurrentActive'
    | 'codeIntent'
    | 'defaultDirect'

export type IsolationRecommendation = {
    mode: TaskIsolationMode
    reason: IsolationRecommendationReason
}

const STORAGE_KEY = 'hapi.newTask.v1.isolationByDir'
const MAX_REMEMBERED_DIRS = 100

const EXPERIMENT_OR_ANALYSIS_RE = /跑实验|补跑|实验|评测|分析|调研|论文|rebuttal|画图|绘图|对比图|\b(benchmark|evaluate|eval|plot|experiment|paper)\b/i
const CODE_OR_PR_RE = /\b(pr|pull request|branch|fix|feat|refactor|bugfix|implement)\b|提\s*pr|开\s*pr|拉分支|修\s*bug|修复|重构|加个功能|新增功能|实现.{0,12}(功能|接口|组件|页面)/i

export function normalizeWorkdirKey(workdir: string): string {
    const trimmed = workdir.trim()
    if (!trimmed) return ''
    if (trimmed === '/') return '/'
    return trimmed.replace(/\/+$/, '')
}

function readStoredMap(): Record<string, TaskIsolationMode> {
    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return {}
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return {}
        const parsed = JSON.parse(raw) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        const out: Record<string, TaskIsolationMode> = {}
        for (const [k, v] of Object.entries(parsed)) {
            if (v === 'simple' || v === 'worktree') {
                out[k] = v
            }
        }
        return out
    } catch {
        return {}
    }
}

export function readRememberedIsolation(workdir: string): TaskIsolationMode | null {
    const key = normalizeWorkdirKey(workdir)
    if (!key) return null
    const map = readStoredMap()
    return map[key] ?? null
}

export function rememberIsolation(workdir: string, mode: TaskIsolationMode): void {
    const key = normalizeWorkdirKey(workdir)
    if (!key) return
    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return
    try {
        const map = readStoredMap()
        delete map[key]
        map[key] = mode
        const entries = Object.entries(map)
        const trimmed = entries.length > MAX_REMEMBERED_DIRS
            ? entries.slice(entries.length - MAX_REMEMBERED_DIRS)
            : entries
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)))
    } catch {
        // Ignore storage quota or private-mode errors.
    }
}

export function hasActiveTaskInDirectory(
    tasks: readonly Pick<TaskSummary, 'workdir' | 'column' | 'archivedAt'>[],
    workdir: string
): boolean {
    const key = normalizeWorkdirKey(workdir)
    if (!key) return false
    return tasks.some((task) => {
        if (task.archivedAt !== null) return false
        if (task.column !== 'running' && task.column !== 'review') return false
        return normalizeWorkdirKey(task.workdir) === key
    })
}

export function recommendTaskIsolation(input: {
    workdir: string
    prompt: string
    isGitRepo?: boolean
    remembered?: TaskIsolationMode | null
    hasActiveTaskInDir?: boolean
}): IsolationRecommendation {
    if (input.isGitRepo === false) {
        return { mode: 'simple', reason: 'notGitRepo' }
    }
    if (input.remembered === 'simple' || input.remembered === 'worktree') {
        return { mode: input.remembered, reason: 'remembered' }
    }
    if (input.hasActiveTaskInDir) {
        return { mode: 'worktree', reason: 'concurrentActive' }
    }
    const prompt = input.prompt.trim()
    if (prompt && CODE_OR_PR_RE.test(prompt) && !EXPERIMENT_OR_ANALYSIS_RE.test(prompt)) {
        return { mode: 'worktree', reason: 'codeIntent' }
    }
    return { mode: 'simple', reason: 'defaultDirect' }
}
