import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useChartTheme } from './chartTheme'

function Ink({ id }: { id: string }) {
    return <span data-testid={id}>{useChartTheme().fg}</span>
}

function setInk(color: string) {
    document.documentElement.style.setProperty('--app-fg', color)
}

afterEach(() => {
    cleanup()
    document.documentElement.removeAttribute('style')
})

describe('useChartTheme', () => {
    it('updates every chart on the page, and charts mounted after a change made while none was', async () => {
        setInk('#111111')
        const view = render(<><Ink id="a" /><Ink id="b" /></>)
        expect(screen.getByTestId('b')).toHaveTextContent('#111111')

        await act(async () => { setInk('#eeeeee') })
        expect(screen.getByTestId('a')).toHaveTextContent('#eeeeee')
        expect(screen.getByTestId('b')).toHaveTextContent('#eeeeee')

        view.unmount()
        setInk('#222222')
        render(<Ink id="c" />)
        expect(screen.getByTestId('c')).toHaveTextContent('#222222')
    })
})
