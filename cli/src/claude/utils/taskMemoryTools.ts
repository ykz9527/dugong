import axios from 'axios'
import { z } from 'zod'
import { AssistantToolMemoryRefSchema } from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { logger } from '@/ui/logger'

/**
 * dugong 2.0 F8: read-only `memory_read` MCP tool for pilot task sessions.
 *
 * Calls `/cli/tasks/memories/read` with this session's id; the hub resolves
 * the owning pilot task and restricts reads strictly to `repo` and `task`
 * scope memories belonging to that task.
 */
export const TASK_MEMORY_TOOL_NAMES = ['memory_read'] as const

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean }

export type TaskMemoryToolRegistrar = {
    registerTool: (
        name: string,
        config: { title: string; description: string; inputSchema: z.ZodObject },
        handler: (args: Record<string, unknown>) => Promise<ToolResult>
    ) => unknown
}

function ok(value: unknown): ToolResult {
    return {
        content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
        isError: false
    }
}

function fail(error: unknown): ToolResult {
    const message = axios.isAxiosError(error)
        ? (error.response?.data as { error?: string } | undefined)?.error ?? error.message
        : error instanceof Error ? error.message : String(error)
    return {
        content: [{ type: 'text', text: `Failed: ${message}` }],
        isError: true
    }
}

export function registerTaskMemoryTools(mcp: TaskMemoryToolRegistrar, sessionId: string): void {
    mcp.registerTool(
        'memory_read',
        {
            title: 'Read memory',
            description: 'Read the full body of a repository or task memory entry listed in your memory index by name.',
            inputSchema: AssistantToolMemoryRefSchema
        },
        async (args) => {
            logger.debug('[taskMemoryTools] memory_read', args)
            try {
                const parsed = AssistantToolMemoryRefSchema.parse(args)
                const response = await axios.post(
                    `${configuration.apiUrl}/cli/tasks/memories/read`,
                    { sessionId, ...parsed },
                    {
                        headers: buildHubRequestHeaders({
                            Authorization: `Bearer ${getAuthToken()}`,
                            'Content-Type': 'application/json'
                        }),
                        timeout: 15_000
                    }
                )
                return ok(response.data)
            } catch (error) {
                return fail(error)
            }
        }
    )
}
