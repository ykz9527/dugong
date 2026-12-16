import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { FueCallout } from './Fue'

function Host(props: { onDismiss: () => void }) {
    const anchorRef = useRef<HTMLButtonElement>(null)
    return (
        <>
            <button ref={anchorRef} type="button">anchor</button>
            <FueCallout title="Tip" body="Body" onDismiss={props.onDismiss} anchorRef={anchorRef} />
        </>
    )
}

describe('FueCallout under a modal', () => {
    it('steps aside while a modal is open, without being dismissed', async () => {
        const onDismiss = vi.fn()
        render(<Host onDismiss={onDismiss} />)
        expect(screen.getByRole('dialog', { name: 'Tip' })).toBeInTheDocument()

        const modal = document.createElement('div')
        modal.setAttribute('aria-modal', 'true')
        document.body.appendChild(modal)
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Tip' })).toBeNull())

        // Escape meant for the modal must not retire the tip.
        fireEvent.keyDown(window, { key: 'Escape' })
        expect(onDismiss).not.toHaveBeenCalled()

        modal.remove()
        await waitFor(() => expect(screen.getByRole('dialog', { name: 'Tip' })).toBeInTheDocument())
    })
})
