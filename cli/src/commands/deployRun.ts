import type { CommandDefinition } from './types'

/** Internal: one phase of a hub deploy run, started by the hub in its own systemd unit. */
export const deployRunCommand: CommandDefinition = {
    name: 'deploy-run',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        const { runDeployProcess } = await import('dugong-hub/deployRun')
        try {
            process.exit(await runDeployProcess(commandArgs))
        } catch (error) {
            console.error('[deploy]', error instanceof Error ? error.message : error)
            process.exit(2)
        }
    }
}
