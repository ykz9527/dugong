import { getFlavorLabel, INSIGHT_DAYS, type SessionInsight, type TaskSummary, type WorkspaceUser } from '@hapi/protocol'
import type { TaskLane } from '@/components/Tasks/lanes'
import { formatTokens } from '@/lib/formatTokens'
import { repoBasename } from './inboxScoring'

/** The dispatch page's charts, as numbers. Everything here is pure. */

export const DIMENSIONS = ['project', 'agent', 'model', 'member', 'machine'] as const
export type Dimension = typeof DIMENSIONS[number]
export const METRICS = ['work', 'tokens', 'wait', 'tasks'] as const
export type Metric = typeof METRICS[number]
export const STATUSES = ['waiting', 'working', 'stopped', 'done', 'parked', 'none'] as const
/** `stopped`: blocked, so it needs a person but not a reply. `none`: a session without a task. */
export type WorkStatus = typeof STATUSES[number]
export type Range = 7 | 14

export type InsightRow = Pick<SessionInsight, 'work' | 'wait' | 'tokens' | 'turns' | 'waiting' | 'hours7' | 'hours14' | 'lastActiveAt' | 'taskId' | 'title' | 'ownerId'>
    & Record<Dimension, string>
    & { id: string; sessionId: string | null; status: WorkStatus }

export type InsightFilters = Partial<Record<Dimension | 'status', string>> & { /** Index into the 28 days. */ day?: number }

/** A card started inside a worktree (`site-worktrees/1222-ab`) still belongs to `site`. */
export function projectName(workdir: string): string {
    const parent = /([^/]+)-worktrees\/[^/]+\/*$/.exec(workdir)
    return parent ? parent[1] : repoBasename(workdir)
}

function statusForLane(task: Pick<TaskSummary, 'column'>, lane: TaskLane): WorkStatus {
    if (lane === 'done') return 'done'
    if (lane === 'parked') return 'parked'
    if (lane === 'working') return 'working'
    return task.column === 'blocked' ? 'stopped' : 'waiting'
}

function statusForColumn(insight: Pick<SessionInsight, 'column' | 'archived'>): WorkStatus {
    if (insight.column === null) return 'none'
    if (insight.archived || insight.column === 'done') return 'done'
    if (insight.column === 'blocked') return 'stopped'
    if (insight.column === 'review') return 'waiting'
    return insight.column === 'running' ? 'working' : 'parked'
}

/**
 * One row per session, plus an empty one for each listed card nothing has run
 * for lately, so counts agree with the list below. Cards in `tasks` take their
 * lane; someone else's (admin view) only have their column.
 */
export function buildInsightRows(input: {
    sessions: readonly SessionInsight[]
    tasks: readonly TaskSummary[]
    laneOf: (task: TaskSummary) => TaskLane
    users: readonly WorkspaceUser[]
    unknownLabel: string
}): InsightRow[] {
    const taskById = new Map(input.tasks.map((task) => [task.id, task]))
    const userNames = new Map(input.users.map((user) => [user.id, user.name]))
    const seen = new Set<string>()
    const rows = input.sessions.map((insight): InsightRow => {
        const task = insight.taskId ? taskById.get(insight.taskId) : undefined
        if (insight.taskId) seen.add(insight.taskId)
        return {
            ...insight,
            id: insight.sessionId,
            title: task?.title ?? insight.title,
            project: projectName(insight.workdir) || input.unknownLabel,
            agent: insight.agent === 'unknown' ? input.unknownLabel : getFlavorLabel(insight.agent),
            model: insight.model ?? input.unknownLabel,
            member: insight.ownerId ? userNames.get(insight.ownerId) ?? input.unknownLabel : input.unknownLabel,
            machine: insight.machineName ?? input.unknownLabel,
            status: task && task.archivedAt === null ? statusForLane(task, input.laneOf(task)) : statusForColumn(insight)
        }
    })
    const none = new Array<number>(INSIGHT_DAYS).fill(0)
    const noHours = new Array<number>(24).fill(0)
    for (const task of input.tasks) {
        if (seen.has(task.id) || task.archivedAt !== null) continue
        const status = statusForLane(task, input.laneOf(task))
        if (status === 'done') continue
        rows.push({
            id: task.id, sessionId: task.currentSessionId, taskId: task.id, title: task.title, ownerId: null,
            project: projectName(task.workdir), agent: getFlavorLabel(task.spawn.flavor), model: task.spawn.model ?? input.unknownLabel,
            member: input.unknownLabel, machine: input.unknownLabel, status, lastActiveAt: task.updatedAt,
            work: none, wait: none, tokens: none, turns: none, waiting: none, hours7: noHours, hours14: noHours
        })
    }
    return rows
}

export function sumRange(values: readonly number[], range: Range, periodsBack: 0 | 1 = 0): number {
    const end = values.length - range * periodsBack
    let sum = 0
    for (let index = end - range; index < end; index += 1) sum += values[index] ?? 0
    return sum
}

/** Rows that pass every filter but `except`: a chart keeps showing what its own filter hides. */
export function filterRows(rows: readonly InsightRow[], filters: InsightFilters, except?: keyof InsightFilters): InsightRow[] {
    return rows.filter((row) => {
        if (filters.day !== undefined && except !== 'day' && !(row.work[filters.day] || row.turns[filters.day])) return false
        if (filters.status !== undefined && except !== 'status' && row.status !== filters.status) return false
        return DIMENSIONS.every((dimension) => dimension === except
            || filters[dimension] === undefined
            || row[dimension] === filters[dimension])
    })
}

/** The cards the list should show, or null for all of them. */
export function filteredTaskIds(rows: readonly InsightRow[], filters: InsightFilters): Set<string> | null {
    if (Object.values(filters).every((value) => value === undefined)) return null
    return new Set(filterRows(rows, filters).flatMap((row) => row.taskId ? [row.taskId] : []))
}

function countTasks(rows: readonly InsightRow[]): number {
    return new Set(rows.map((row) => row.taskId ?? row.id)).size
}

export function countByStatus(rows: readonly InsightRow[], range: Range): Record<WorkStatus, number> {
    const counts = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<WorkStatus, number>
    for (const status of STATUSES) {
        counts[status] = countTasks(rows.filter((row) => row.status === status
            && (status !== 'done' || sumRange(row.work, range) > 0)))
    }
    return counts
}

/** Cards waiting for a person at each day's end; today's is how many wait now. */
export function backlogByDay(rows: readonly InsightRow[], range: Range): number[] {
    const length = INSIGHT_DAYS
    const days: number[] = []
    for (let day = length - range; day < length - 1; day += 1) {
        days.push(countTasks(rows.filter((row) => row.taskId && row.waiting[day])))
    }
    days.push(countTasks(rows.filter((row) => row.status === 'waiting' || row.status === 'stopped')))
    return days
}

/** Hours of agent work per day; `periodsBack: 1` is the period before. */
export function workHoursByDay(rows: readonly InsightRow[], range: Range, periodsBack: 0 | 1 = 0): number[] {
    const start = INSIGHT_DAYS - range * (periodsBack + 1)
    return Array.from({ length: range }, (_, day) => rows.reduce((sum, row) => sum + row.work[start + day], 0) / 60)
}

export function metricValue(rows: readonly InsightRow[], metric: Metric, range: Range, periodsBack: 0 | 1 = 0): number {
    if (metric === 'tasks') return countTasks(rows.filter((row) => sumRange(row.work, range, periodsBack) > 0))
    const sum = rows.reduce((total, row) => total + sumRange(row[metric], range, periodsBack), 0)
    return metric === 'tokens' ? sum : sum / 60
}

export type Group = { name: string; value: number; previous: number; rows: InsightRow[]; /** Several small groups in one. */ rest: boolean }

/** Largest first. Past `limit`, the small ones become one row. */
export function groupRows(
    rows: readonly InsightRow[],
    dimension: Dimension,
    metric: Metric,
    range: Range,
    limit: number,
    restLabel: string
): Group[] {
    const byName = new Map<string, InsightRow[]>()
    for (const row of rows) byName.set(row[dimension], [...(byName.get(row[dimension]) ?? []), row])
    const measure = (name: string, members: InsightRow[], rest: boolean): Group => ({
        name, rows: members, rest,
        value: metricValue(members, metric, range),
        previous: metricValue(members, metric, range, 1)
    })
    const groups = [...byName].map(([name, members]) => measure(name, members, false))
        .filter((group) => group.value > 0 || group.previous > 0)
        .sort((a, b) => b.value - a.value || b.previous - a.previous)
    if (groups.length <= limit) return groups
    const small = groups.slice(limit - 1)
    return [...groups.slice(0, limit - 1), measure(restLabel, small.flatMap((group) => group.rows), true)]
}

export type TaskPoint = { taskId: string; sessionId: string | null; title: string; project: string; agent: string; member: string; status: WorkStatus; workHours: number; waitHours: number; tokens: number }

/** Unfinished cards with what they cost this period. */
export function openTaskPoints(rows: readonly InsightRow[], range: Range): TaskPoint[] {
    const points = new Map<string, TaskPoint>()
    for (const row of [...rows].sort((a, b) => a.lastActiveAt - b.lastActiveAt)) {
        if (!row.taskId || (row.status !== 'waiting' && row.status !== 'stopped' && row.status !== 'working')) continue
        const previous = points.get(row.taskId)
        points.set(row.taskId, {
            taskId: row.taskId, sessionId: row.sessionId, title: row.title ?? '', project: row.project, agent: row.agent,
            member: row.member, status: row.status,
            workHours: (previous?.workHours ?? 0) + sumRange(row.work, range) / 60,
            waitHours: (previous?.waitHours ?? 0) + sumRange(row.wait, range) / 60,
            tokens: (previous?.tokens ?? 0) + sumRange(row.tokens, range)
        })
    }
    return [...points.values()].filter((point) => point.workHours > 0 || point.waitHours > 0)
}

export type UserUsage = {
    id: string | null
    name: string
    workByDay: number[]
    hours: number[]
    workHours: number
    waitHours: number
    tokens: number
    turns: number
    sessions: number
    done: number
    waiting: number
    working: number
    /** Minutes of work per message a person sent. */
    minutesPerTurn: number | null
    lastActiveAt: number | null
    tokensByAgent: Record<string, number>
    rows: InsightRow[]
}

export function usageByUser(
    rows: readonly InsightRow[],
    users: readonly WorkspaceUser[],
    range: Range,
    unownedLabel: string
): UserUsage[] {
    const people: Array<{ id: string | null; name: string }> = users.map((user) => ({ id: user.id, name: user.name }))
    const measured = [...people, { id: null, name: unownedLabel }].map((person): UserUsage => {
        const own = rows.filter((row) => row.ownerId === person.id && row.sessionId !== null)
        const recent = own.filter((row) => sumRange(row.work, range) > 0)
        const counts = countByStatus(own, range)
        const workHours = metricValue(own, 'work', range)
        const turns = own.reduce((sum, row) => sum + sumRange(row.turns, range), 0)
        const tokensByAgent: Record<string, number> = {}
        for (const row of recent) tokensByAgent[row.agent] = (tokensByAgent[row.agent] ?? 0) + sumRange(row.tokens, range)
        return {
            ...person, rows: own, workHours, turns, tokensByAgent,
            workByDay: workHoursByDay(own, range),
            hours: Array.from({ length: 24 }, (_, hour) => own.reduce((sum, row) => sum + (range === 7 ? row.hours7 : row.hours14)[hour], 0)),
            waitHours: metricValue(own, 'wait', range),
            tokens: metricValue(own, 'tokens', range),
            sessions: recent.length,
            done: counts.done,
            waiting: counts.waiting + counts.stopped,
            working: counts.working,
            minutesPerTurn: turns > 0 ? workHours * 60 / turns : null,
            lastActiveAt: own.length > 0 ? Math.max(...own.map((row) => row.lastActiveAt)) : null
        }
    })
    return measured.filter((person) => person.id !== null || person.workHours > 0)
}

export function formatHours(hours: number): string {
    if (hours === 0) return '0'
    return hours < 9.95 ? hours.toFixed(1) : Math.round(hours).toLocaleString('en-US')
}

export function formatMetric(value: number, metric: Metric): string {
    if (metric === 'tokens') return formatTokens(value)
    return metric === 'tasks' ? String(value) : formatHours(value)
}
