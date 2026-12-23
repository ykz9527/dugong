import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { STARTUP_GRACE_MS } from '../sync/taskOrchestrator'
import { readIdleTurn } from './turnState'

function setup() {
    const store = new Store(':memory:')
    const created = store.tasks.create({ namespace: 'default', title: 't', prompt: 'p', workdir: '/srv/x', spawn: {} })
    store.sessions.getOrCreateSession('s', { path: '/srv/x', host: 'h' }, null, 'default', undefined, undefined, undefined, 's')
    const started = store.tasks.startRun({ taskId: created.id, namespace: 'default', origin: 'user' })
    if (started.outcome !== 'started') throw new Error('expected a started run')
    store.tasks.attachRunSession(started.run.id, 's')
    const task = store.tasks.get(created.id)
    if (!task) throw new Error('task')
    return { store, task, later: started.run.startedAt + STARTUP_GRACE_MS + 1 }
}

const idle = { id: 's', active: true, thinking: false }

describe('readIdleTurn', () => {
    it('reports the end of a turn with the agent\'s last words', () => {
        const { store, task, later } = setup()
        store.messages.addMessage('s', { role: 'agent', content: { type: 'codex', data: { type: 'message', message: '⚠ 401\n' } } })
        store.messages.addMessage('s', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } })
        expect(readIdleTurn(store, task, idle as never, later)?.lastText).toBe('⚠ 401')

        store.messages.addMessage('s', { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: 'Stopping here.' }] } } } })
        expect(readIdleTurn(store, task, idle as never, later)?.lastText).toBe('Stopping here.')
    })

    it('leaves a working, starting, waiting or disconnected card alone', () => {
        const { store, task, later } = setup()
        store.messages.addMessage('s', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } })
        expect(readIdleTurn(store, task, { ...idle, thinking: true } as never, later)).toBeNull()
        expect(readIdleTurn(store, task, { ...idle, backgroundTaskCount: 1 } as never, later)).toBeNull()
        expect(readIdleTurn(store, task, { ...idle, active: false } as never, later)).toBeNull()
        expect(readIdleTurn(store, task, idle as never, later - STARTUP_GRACE_MS)).toBeNull()
        store.messages.addMessage('s', { role: 'user', content: { type: 'text', text: 'go on' } }, 'local-1')
        expect(readIdleTurn(store, task, idle as never, later)).toBeNull()
    })
})
