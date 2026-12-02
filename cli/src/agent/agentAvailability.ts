import type { AgentFlavor } from '@hapi/protocol'
import { resolveCodexCommand } from '@/codex/utils/codexExecutable'
import { getAgentLaunchCommand, resolveExecutable } from './agentLaunchCommand'

type LaunchEnvironment = Record<string, string | undefined>

/** Whether the agent's launch command resolves on this machine (quota probes skip missing CLIs). */
export function getAgentAvailability(
    agent: AgentFlavor,
    env: LaunchEnvironment = process.env,
): { agent: AgentFlavor; available: boolean } {
    const command = agent === 'codex' ? resolveCodexCommand().command : getAgentLaunchCommand(agent, env)
    return {
        agent,
        available: resolveExecutable(command, { pathValue: env.PATH, pathExt: env.PATHEXT }) !== null,
    }
}
