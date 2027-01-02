import type { FitAddon as FitAddonClass } from '@xterm/addon-fit'
import type { WebLinksAddon as WebLinksAddonClass } from '@xterm/addon-web-links'
import type { Terminal as TerminalClass } from '@xterm/xterm'

export type XtermModules = {
    Terminal: typeof TerminalClass
    FitAddon: typeof FitAddonClass
    WebLinksAddon: typeof WebLinksAddonClass
}

let pendingXtermPromise: Promise<XtermModules> | null = null

export function loadXterm(): Promise<XtermModules> {
    if (!pendingXtermPromise) {
        pendingXtermPromise = Promise.all([
            import('@xterm/xterm'),
            import('@xterm/addon-fit'),
            import('@xterm/addon-web-links'),
            import('@xterm/xterm/css/xterm.css')
        ])
            .then(([xtermModule, fitModule, webLinksModule]) => ({
                Terminal: xtermModule.Terminal,
                FitAddon: fitModule.FitAddon,
                WebLinksAddon: webLinksModule.WebLinksAddon
            }))
            .catch((error: unknown) => {
                pendingXtermPromise = null
                throw error
            })
    }
    return pendingXtermPromise
}

export function resetXtermLoaderForTests(): void {
    pendingXtermPromise = null
}
