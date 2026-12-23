import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { TaskSummary } from '@hapi/protocol'
import { useConsoleOpenSessionId } from '@/lib/consoleChrome'

export type DispatchSection = 'waiting' | 'working'

export type OpenCard = {
    task: TaskSummary
    sessionId: string
    section: DispatchSection
    index: number
}

/** `sessionIds`: every id the open card has had, since the URL and the task list learn of a new one at different times. */
type Pin = { taskId: string; sessionIds: string[]; section: DispatchSection; index: number }

/**
 * Which card is open in place, and where.
 *
 * The session id lives in the URL. The place is pinned when the window opens:
 * the card may change lane while someone is typing (the agent starts, CI goes
 * green), and moving the window would throw the conversation view away.
 */
export function useOpenCard(
    tasks: readonly TaskSummary[],
    sections: Record<DispatchSection, readonly TaskSummary[]>
) {
    const navigate = useNavigate()
    const openSessionId = useConsoleOpenSessionId()
    const [pin, setPin] = useState<Pin | null>(null)

    const activePin = pin && openSessionId && pin.sessionIds.includes(openSessionId) ? pin : null
    if (pin && !openSessionId) setPin(null)
    const task = openSessionId
        ? tasks.find((candidate) => activePin
            ? candidate.id === activePin.taskId
            : candidate.currentSessionId === openSessionId) ?? null
        : null

    let card: OpenCard | null = null
    if (task && openSessionId) {
        const place = activePin ?? locate(task, sections)
        card = { task, sessionId: openSessionId, section: place.section, index: place.index }
        if (!activePin) {
            setPin({ taskId: task.id, sessionIds: [openSessionId], section: place.section, index: place.index })
        }
    }

    const show = useCallback((sessionId: string | null, replace: boolean) => {
        void navigate({
            to: '/console',
            search: sessionId ? { open: sessionId } : {},
            replace,
            resetScroll: false
        })
    }, [navigate])

    const open = useCallback((sessionId: string) => show(sessionId, false), [show])
    const close = useCallback(() => show(null, true), [show])
    const changeSession = useCallback((sessionId: string) => {
        setPin((current) => current ? { ...current, sessionIds: [...current.sessionIds, sessionId] } : current)
        show(sessionId, true)
    }, [show])

    // The hub can move a card to a new session on its own (a reopen elsewhere,
    // a handoff). Only a change counts: after a resume from here the list still
    // names the old session for a moment.
    const taskSessionId = task?.currentSessionId ?? null
    const [seen, setSeen] = useState<{ taskId: string; sessionId: string | null } | null>(null)
    const taskId = task?.id ?? null
    useEffect(() => {
        if (!taskId) {
            setSeen(null)
            return
        }
        if (seen?.taskId === taskId && seen.sessionId === taskSessionId) return
        setSeen({ taskId, sessionId: taskSessionId })
        if (seen?.taskId === taskId && taskSessionId && taskSessionId !== openSessionId) {
            changeSession(taskSessionId)
        }
    }, [seen, taskId, taskSessionId, openSessionId, changeSession])

    return { card, open, close, changeSession }
}

function locate(task: TaskSummary, sections: Record<DispatchSection, readonly TaskSummary[]>): { section: DispatchSection; index: number } {
    const working = sections.working.findIndex((candidate) => candidate.id === task.id)
    if (working >= 0) return { section: 'working', index: working }
    return { section: 'waiting', index: Math.max(0, sections.waiting.findIndex((candidate) => candidate.id === task.id)) }
}

/** The section's rows with the open card held at its pinned place. */
export function withOpenCard(tasks: readonly TaskSummary[], card: OpenCard | null, section: DispatchSection): TaskSummary[] {
    if (!card) return [...tasks]
    const rows = tasks.filter((task) => task.id !== card.task.id)
    if (card.section === section) rows.splice(card.index, 0, card.task)
    return rows
}
