import type { CommandDefinition } from './types'

/** Internal: runs inside the bugfix sandbox in front of the agent (see sandbox/relay.ts). */
export const sandboxRelayCommand: CommandDefinition = {
    name: 'sandbox-relay',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        const { runSandboxRelay } = await import('@/sandbox/relay')
        await runSandboxRelay(commandArgs)
    }
}
