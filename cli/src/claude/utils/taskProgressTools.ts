import axios from 'axios'
import { z } from 'zod'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { logger } from '@/ui/logger'

/**
 * dugong 2.0 F3: `report_progress` MCP tool for pilot task sessions.
 *
 * Agents call this at major milestones with a short phase label (and optional
 * 0-100 percent) so the sidebar `Working` lane and task detail drawer show
 * semantic progress without reading the full transcript.
 */
export const TASK_PROGRESS_TOOL_NAMES = ['report_progress'] as const

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean }

export type TaskProgressToolRegistrar = {
    registerTool: (
        name: string,
        config: { title: string; description: string; inputSchema: z.ZodObject },
        handler: (args: Record<string, unknown>) => Promise<ToolResult>
    ) => unknown
}

const ReportProgressInputSchema = z.object({
    text: z.string().trim().min(1).max(120).describe('Short current phase label (e.g. "Reproducing bug", "Writing unit tests")'),
    percent: z.number().int().min(0).max(100).optional().describe('Optional rough completion percentage (0-100)')
})

export function registerTaskProgressTools(mcp: TaskProgressToolRegistrar, sessionId: string): void {
    mcp.registerTool(
        'report_progress',
        {
            title: 'Report Task Progress',
            description: 'Report a concise semantic phase label (and optional 0-100 percent) for the current task card so the sidebar shows what stage you are working on.',
            inputSchema: ReportProgressInputSchema
        },
        async (args) => {
            logger.debug('[taskProgressTools] report_progress', args)
            try {
                const parsed = ReportProgressInputSchema.parse(args)
                await axios.post(
                    `${configuration.apiUrl}/cli/tasks/progress`,
                    { sessionId, ...parsed },
                    {
                        headers: buildHubRequestHeaders({
                            Authorization: `Bearer ${getAuthToken()}`,
                            'Content-Type': 'application/json'
                        }),
                        timeout: 15_000
                    }
                )
                const suffix = parsed.percent !== undefined ? ` (${parsed.percent}%)` : ''
                return {
                    content: [{ type: 'text', text: `Progress updated: ${parsed.text}${suffix}` }],
                    isError: false
                }
            } catch (error) {
                const message = axios.isAxiosError(error)
                    ? (error.response?.data as { error?: string } | undefined)?.error ?? error.message
                    : error instanceof Error ? error.message : String(error)
                return {
                    content: [{ type: 'text', text: `Failed to report progress: ${message}` }],
                    isError: true
                }
            }
        }
    )
}
