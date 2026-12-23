import { INSIGHT_DAYS, type SessionInsight } from '@hapi/protocol/apiTypes'
import { isOwnedByWorkspaceUser } from '@hapi/protocol'
import type { Store, StoredSession, StoredTask } from '../store'
import { collectUsageEvents, usageDeltas } from './usageService'

/**
 * What the dispatch page charts: per session and local day, how long the agent
 * worked, how long it waited for a person, and what it used.
 *
 * Derived from when messages were written, never from what they say, so it
 * covers history from before the charts existed.
 */

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** A quiet spell up to this long is a slow tool or a long think, not an idle agent. */
const MAX_WORK_GAP_MIN = 30
/** Let requests through between batches of sessions. */
const YIELD_AFTER_MS = 30

export type DayGrid = { days: string[]; /** Local midnights; one more than `days`, the last being tomorrow's. */ starts: number[] }

export function createDayGrid(now: number, timeZone: string): DayGrid {
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    })
    const read = (at: number) => {
        const parts = new Map(formatter.formatToParts(new Date(at)).map((part) => [part.type, part.value]))
        const sinceMidnight = Number(parts.get('hour')) * HOUR_MS + Number(parts.get('minute')) * 60_000 + Number(parts.get('second')) * 1000
        return { key: `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`, sinceMidnight }
    }
    const local = (at: number) => {
        const { key, sinceMidnight } = read(at)
        const guess = at - (at % 1000) - sinceMidnight
        // A clock change since midnight puts the guess an hour off, on either side.
        const off = read(guess)
        return { key, midnight: off.key === key ? guess - off.sinceMidnight : guess + DAY_MS - off.sinceMidnight }
    }
    const today = local(now)
    const days = [today.key]
    // From one local noon to the day before: a clock change cannot skip a date.
    const starts = [today.midnight, local(today.midnight + DAY_MS + HOUR_MS * 12).midnight]
    while (days.length < INSIGHT_DAYS) {
        const previous = local(starts[0] - HOUR_MS * 12)
        days.unshift(previous.key)
        starts.unshift(local(previous.midnight + HOUR_MS * 12).midnight)
    }
    return { days, starts }
}

function dayIndex(grid: DayGrid, at: number): number {
    for (let index = grid.days.length - 1; index >= 0; index -= 1) {
        if (at >= grid.starts[index]) return at < grid.starts[index + 1] ? index : -1
    }
    return -1
}

function addSpan(target: number[], grid: DayGrid, from: number, to: number): void {
    for (let index = 0; index < grid.days.length; index += 1) {
        const overlap = Math.min(to, grid.starts[index + 1]) - Math.max(from, grid.starts[index])
        if (overlap > 0) target[index] += overlap / 60_000
    }
}

type Activity = { work: number[]; wait: number[]; waiting: number[] }

/**
 * Split a session's time into work and waiting.
 *
 * `minutes` are those with any message, `turns` when people wrote. A gap that
 * ends with a person writing was the agent waiting for them; any other gap is
 * the agent still busy, up to `MAX_WORK_GAP_MIN`. `tail` closes the last wait:
 * now for a card still waiting; for a finished one when it was settled, which
 * counts it as waiting on those days but adds no waiting time.
 */
export function measureActivity(
    grid: DayGrid,
    minutes: readonly number[],
    turns: readonly number[],
    tail: { until: number; open: boolean } | null
): Activity {
    const zeros = () => new Array<number>(grid.days.length).fill(0)
    const activity: Activity = { work: zeros(), wait: zeros(), waiting: zeros() }
    const addWait = (from: number, to: number, timed = true) => {
        if (timed) addSpan(activity.wait, grid, from, to)
        for (let index = 0; index < grid.days.length - 1; index += 1) {
            const dayEnd = grid.starts[index + 1]
            if (from < dayEnd && to > dayEnd) activity.waiting[index] = 1
        }
    }
    const turnMinutes = turns.map((at) => Math.floor(at / 60_000))
    let turnIndex = 0
    for (let index = 0; index < minutes.length; index += 1) {
        const minute = minutes[index]
        const next = minutes[index + 1]
        while (turnIndex < turnMinutes.length && turnMinutes[turnIndex] <= minute) turnIndex += 1
        if (next === undefined) {
            addSpan(activity.work, grid, minute * 60_000, (minute + 1) * 60_000)
            if (tail && tail.until > minute * 60_000) addWait(minute * 60_000, tail.until, tail.open)
            continue
        }
        if (turnIndex < turnMinutes.length && turnMinutes[turnIndex] <= next && next - minute > 1) {
            addWait(minute * 60_000, turnMinutes[turnIndex] * 60_000)
            continue
        }
        const worked = next - minute <= MAX_WORK_GAP_MIN ? next - minute : 1
        addSpan(activity.work, grid, minute * 60_000, (minute + worked) * 60_000)
    }
    return activity
}

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null
}

function lastWait(task: StoredTask, now: number): { until: number; open: boolean } | null {
    if (task.archivedAt !== null) return { until: task.archivedAt, open: false }
    if (task.column === 'done') return { until: task.updatedAt, open: false }
    return task.column === 'review' || task.column === 'blocked' ? { until: now, open: true } : null
}

export async function collectSessionInsights(
    store: Store,
    namespace: string,
    timeZone: string,
    now: number = Date.now()
): Promise<{ days: string[]; sessions: SessionInsight[] }> {
    const grid = createDayGrid(now, timeZone)
    const from = grid.starts[0]
    const tasks = store.tasks.list(namespace, { includeArchived: true })
    const taskById = new Map(tasks.map((task) => [task.id, task]))
    const taskBySession = new Map<string, StoredTask>()
    for (const run of store.tasks.listRunsByTaskIds(tasks.map((task) => task.id))) {
        const task = taskById.get(run.taskId)
        if (run.sessionId && task) taskBySession.set(run.sessionId, task)
    }
    for (const task of tasks) if (task.currentSessionId) taskBySession.set(task.currentSessionId, task)
    // Between its runs a scheduled card waits for the clock, not for a person.
    const scheduled = new Set(store.taskSchedules.list(namespace).map((schedule) => schedule.taskId))
    const users = store.workspaceUsers.list(namespace)
    const machineNames = new Map(store.machines.getMachinesByNamespace(namespace).map((machine) => {
        const metadata = record(machine.metadata)
        return [machine.id, text(metadata.displayName) ?? text(metadata.host) ?? machine.id]
    }))

    const describe = (session: StoredSession): SessionInsight | null => {
        const task = taskBySession.get(session.id)
        // A replaced session's last wait ended when the next one took over.
        const isCurrent = task?.currentSessionId === session.id
        const minutes = store.messages.getActiveMinutes(session.id, from)
        const last = minutes.at(-1)
        if (last === undefined) return null
        const tail = isCurrent && !scheduled.has(task.id) ? lastWait(task, now) : null
        if (last * 60_000 < from && (tail === null || tail.until <= from)) return null

        const turnTimes = store.messages.getUserTurnTimes(session.id, from)
        const isScheduled = task !== undefined && scheduled.has(task.id)
        const activity = measureActivity(grid, minutes, turnTimes, tail)
        const zeros = (length: number) => new Array<number>(length).fill(0)
        const turns = zeros(INSIGHT_DAYS)
        const hours7 = zeros(24)
        const hours14 = zeros(24)
        for (const at of isScheduled ? [] : turnTimes) {
            const day = dayIndex(grid, at)
            if (day < 0) continue
            turns[day] += 1
            const hour = Math.min(23, Math.floor((at - grid.starts[day]) / HOUR_MS))
            if (day >= INSIGHT_DAYS - 14) hours14[hour] += 1
            if (day >= INSIGHT_DAYS - 7) hours7[hour] += 1
        }

        collectUsageEvents(store, [session])
        const tokens = zeros(INSIGHT_DAYS)
        let model = session.model
        for (const delta of usageDeltas(store.usage.getEvents([session.id]))) {
            const day = dayIndex(grid, delta.event.createdAt)
            if (day < 0) continue
            tokens[day] += delta.inputTokens + delta.outputTokens
            model = delta.event.model ?? model
        }

        const metadata = record(session.metadata)
        const machineId = session.machineId ?? text(metadata.machineId) ?? task?.machineId ?? null
        const worktree = record(metadata.worktree)
        const paths = [task?.workdir, task?.worktreePath, text(metadata.path), text(worktree.basePath), text(worktree.worktreePath)]
        return {
            sessionId: session.id,
            taskId: task?.id ?? null,
            title: task?.title ?? text(metadata.name) ?? text(record(metadata.summary).text),
            workdir: task?.workdir ?? text(worktree.basePath) ?? text(metadata.path) ?? '',
            agent: text(metadata.flavor) ?? 'unknown',
            model,
            machineId,
            machineName: machineId ? machineNames.get(machineId) ?? null : null,
            ownerId: users.find((user) => isOwnedByWorkspaceUser(paths, user.paths))?.id ?? null,
            column: task?.column ?? null,
            archived: task ? task.archivedAt !== null : false,
            lastActiveAt: last * 60_000,
            work: activity.work.map(Math.round),
            wait: isScheduled ? zeros(INSIGHT_DAYS) : activity.wait.map(Math.round),
            waiting: isScheduled ? zeros(INSIGHT_DAYS) : activity.waiting,
            tokens,
            turns,
            hours7,
            hours14
        }
    }

    const sessions: SessionInsight[] = []
    let batchStartedAt = performance.now()
    for (const session of store.sessions.getSessionsByNamespace(namespace)) {
        const insight = describe(session)
        if (insight) sessions.push(insight)
        if (performance.now() - batchStartedAt > YIELD_AFTER_MS) {
            await new Promise((resolve) => setTimeout(resolve, 0))
            batchStartedAt = performance.now()
        }
    }
    return { days: grid.days, sessions }
}
