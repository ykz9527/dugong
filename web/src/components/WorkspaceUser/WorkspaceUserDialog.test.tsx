import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { WorkspaceUserDialog } from './WorkspaceUserDialog'

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

function makeApi() {
    return {
        getWorkspaceUsers: vi.fn(async () => ({
            workspaceUsers: [{ id: 'u-1', name: 'Alice', paths: ['/workspace/demo'] }],
        })),
        createWorkspaceUser: vi.fn(async (input: { name: string; paths: string[] }) => ({
            user: { id: 'u-2', ...input },
        })),
        updateWorkspaceUser: vi.fn(async (id: string, patch: { name?: string; paths?: string[] }) => ({
            user: { id, name: patch.name ?? 'Alice', paths: patch.paths ?? [] },
        })),
        deleteWorkspaceUser: vi.fn(async () => ({ ok: true })),
    } as unknown as ApiClient
}

describe('WorkspaceUserDialog IME Enter guard', () => {
    it('ignores IME composition Enter on rename and create inputs while allowing plain Enter', async () => {
        const api = makeApi()
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <WorkspaceUserDialog api={api} machines={[]} onClose={() => {}} />
                </I18nProvider>
            </QueryClientProvider>
        )

        const renameInput = await screen.findByDisplayValue('Alice') as HTMLInputElement
        const blurSpy = vi.spyOn(renameInput, 'blur')
        fireEvent.change(renameInput, { target: { value: 'Bob' } })

        fireEvent.keyDown(renameInput, { key: 'Enter', isComposing: true })
        fireEvent.keyDown(renameInput, { key: 'Enter', isComposing: false, keyCode: 229 })
        expect(blurSpy).not.toHaveBeenCalled()

        fireEvent.keyDown(renameInput, { key: 'Enter', isComposing: false, keyCode: 13 })
        expect(blurSpy).toHaveBeenCalledTimes(1)

        const inputs = screen.getAllByRole('textbox')
        const createInput = inputs.find((el) => el !== renameInput) as HTMLInputElement
        expect(createInput).toBeTruthy()
        fireEvent.change(createInput, { target: { value: 'Charlie' } })

        fireEvent.keyDown(createInput, { key: 'Enter', isComposing: true })
        fireEvent.keyDown(createInput, { key: 'Enter', isComposing: false, keyCode: 229 })
        expect(api.createWorkspaceUser).not.toHaveBeenCalled()

        fireEvent.keyDown(createInput, { key: 'Enter', isComposing: false, keyCode: 13 })
        await waitFor(() => expect(api.createWorkspaceUser).toHaveBeenCalledWith({
            name: 'Charlie',
            paths: [],
        }))
    })
})
