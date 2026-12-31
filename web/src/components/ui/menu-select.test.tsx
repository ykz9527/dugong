import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MenuSelect } from './menu-select'

afterEach(() => {
    cleanup()
})

describe('MenuSelect', () => {
    it('ignores IME composition Enter in the search filter and commits on plain Enter', () => {
        const onChange = vi.fn()
        render(
            <MenuSelect
                value="a"
                ariaLabel="Timezone"
                searchPlaceholder="Search timezone"
                options={[
                    { value: 'a', label: 'Asia/Shanghai' },
                    { value: 'b', label: 'Europe/London' },
                ]}
                onChange={onChange}
            />
        )

        fireEvent.click(screen.getByRole('button', { name: 'Timezone' }))
        const searchInput = screen.getByPlaceholderText('Search timezone')
        fireEvent.change(searchInput, { target: { value: 'London' } })

        fireEvent.keyDown(searchInput, { key: 'Enter', isComposing: true })
        fireEvent.keyDown(searchInput, { key: 'Enter', isComposing: false, keyCode: 229 })
        expect(onChange).not.toHaveBeenCalled()

        fireEvent.keyDown(searchInput, { key: 'Enter', isComposing: false, keyCode: 13 })
        expect(onChange).toHaveBeenCalledWith('b')
    })
})
