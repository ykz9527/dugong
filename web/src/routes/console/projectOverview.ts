import type { TaskSummary } from '@hapi/protocol'
import { laneForTask, type TaskLane } from '@/components/Tasks/lanes'

export type ProjectTaskItem = {
    task: TaskSummary
    lane: TaskLane
    pendingRequests: number
}

export type ProjectGroup = {
    /** Normalized workdir key. */
    workdir: string
    /** Friendly repo/project name (disambiguated when two projects share a basename). */
    name: string
    /** Compact display path shown under the project name. */
    shortPath: string
    /** Non-done active tasks, ordered by urgency then recency. */
    activeTasks: ProjectTaskItem[]
    /** Count of completed (non-archived) tasks in this project. */
    doneCount: number
    counts: {
        needsYou: number
        inReview: number
        working: number
        mergeable: number
        parked: number
    }
    /** Latest activity timestamp among non-archived tasks in this project. */
    latestUpdatedAt: number
}

const LANE_PRIORITY: Record<TaskLane, number> = {
    'needs-you': 0,
    mergeable: 1,
    'in-review': 2,
    working: 3,
    conversations: 4,
    parked: 5,
    done: 6,
}

export function normalizeProjectWorkdir(workdir: string): string {
    const trimmed = workdir.trim().replace(/[\\/]+$/, '')
    return trimmed || workdir.trim() || '/'
}

export function formatShortProjectPath(workdir: string): string {
    const normalized = normalizeProjectWorkdir(workdir)
    const homeMatch = /^\/(?:home|Users)\/[^/]+(\/.*)?$/.exec(normalized)
    if (homeMatch) {
        return `~${homeMatch[1] ?? ''}`
    }
    const parts = normalized.split(/[\\/]+/).filter(Boolean)
    if (parts.length <= 3) return normalized
    return `…/${parts.slice(-3).join('/')}`
}

function basenameOf(workdir: string): string {
    const parts = workdir.split(/[\\/]+/).filter(Boolean)
    return parts[parts.length - 1] ?? workdir
}

function parentAndBaseOf(workdir: string): string {
    const parts = workdir.split(/[\\/]+/).filter(Boolean)
    if (parts.length >= 2) {
        return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
    }
    return parts[0] ?? workdir
}

/**
 * Group non-archived tasks by project directory (`task.workdir`) so the
 * Dispatch view can show a high-level project panorama instead of a flat list.
 */
export function buildProjectOverview(
    tasks: readonly TaskSummary[],
    pendingFor: (task: TaskSummary) => number
): ProjectGroup[] {
    const buckets = new Map<string, ProjectGroup>()

    for (const task of tasks) {
        if (task.archivedAt !== null) continue
        const key = normalizeProjectWorkdir(task.workdir)
        const pendingRequests = pendingFor(task)
        const lane = laneForTask(task, pendingRequests)

        let group = buckets.get(key)
        if (!group) {
            group = {
                workdir: key,
                name: basenameOf(key),
                shortPath: formatShortProjectPath(key),
                activeTasks: [],
                doneCount: 0,
                counts: {
                    needsYou: 0,
                    inReview: 0,
                    working: 0,
                    mergeable: 0,
                    parked: 0,
                },
                latestUpdatedAt: task.updatedAt,
            }
            buckets.set(key, group)
        } else if (task.updatedAt > group.latestUpdatedAt) {
            group.latestUpdatedAt = task.updatedAt
        }

        if (lane === 'done') {
            group.doneCount += 1
        } else {
            group.activeTasks.push({ task, lane, pendingRequests })
            if (lane === 'needs-you') group.counts.needsYou += 1
            else if (lane === 'in-review') group.counts.inReview += 1
            else if (lane === 'working') group.counts.working += 1
            else if (lane === 'mergeable') group.counts.mergeable += 1
            else if (lane === 'parked' || lane === 'conversations') group.counts.parked += 1
        }
    }

    const groups = [...buckets.values()]

    // Disambiguate projects sharing the same folder basename (e.g. `foo/app` vs `bar/app`).
    const nameFreq = new Map<string, number>()
    for (const group of groups) {
        nameFreq.set(group.name, (nameFreq.get(group.name) ?? 0) + 1)
    }
    for (const group of groups) {
        if ((nameFreq.get(group.name) ?? 0) > 1) {
            group.name = parentAndBaseOf(group.workdir)
        }
        group.activeTasks.sort((a, b) => {
            const pDiff = LANE_PRIORITY[a.lane] - LANE_PRIORITY[b.lane]
            if (pDiff !== 0) return pDiff
            return b.task.updatedAt - a.task.updatedAt
        })
    }

    return groups.sort((a, b) => {
        const aAttention = a.counts.needsYou + a.counts.inReview + a.counts.mergeable
        const bAttention = b.counts.needsYou + b.counts.inReview + b.counts.mergeable
        if ((a.activeTasks.length > 0) !== (b.activeTasks.length > 0)) {
            return a.activeTasks.length > 0 ? -1 : 1
        }
        if (aAttention !== bAttention) return bAttention - aAttention
        if (a.activeTasks.length !== b.activeTasks.length) {
            return b.activeTasks.length - a.activeTasks.length
        }
        return b.latestUpdatedAt - a.latestUpdatedAt
    })
}
