import axios from 'axios'
import { z } from 'zod'
import { BugfixProgressStageSchema } from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'

/**
 * The one tool a bug fix card gets beyond display: report how the fix is
 * going. The hub works out from this session's id which report that is, so
 * the agent can only ever move its own report.
 */
export const BUGFIX_TOOL_NAMES = ['bug_report_progress'] as const

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean }

export type BugfixToolRegistrar = {
    registerTool: (
        name: string,
        config: { title: string; description: string; inputSchema: Record<string, z.ZodTypeAny> },
        handler: (args: Record<string, unknown>) => Promise<ToolResult>
    ) => void
}

export function registerBugfixTools(mcp: BugfixToolRegistrar, sessionId: string): void {
    mcp.registerTool('bug_report_progress', {
        title: 'Report Bug Fix Progress',
        description: [
            'Report progress on the bug report this card fixes. Call it at each milestone:',
            '`reproduced` once a failing test or command shows the bug (evidence: the test name and the failing output);',
            '`cannot_reproduce` when you tried and could not (evidence: what you tried; question: optionally one short question for the reporter, in Chinese, addressing them as 你);',
            '`fixed` after the fix is committed on this branch and `bun typecheck && bun run test` pass (evidence: root cause, what changed, the test that now passes; prTitle: a conventional-commit style title in English);',
            '`needs_human` when the fix needs a decision or access you do not have (evidence: why).',
            'After `fixed`, the hub pushes the branch and opens the pull request; do not push yourself.'
        ].join(' '),
        inputSchema: {
            stage: BugfixProgressStageSchema,
            evidence: z.string().min(1).max(4000),
            question: z.string().max(200).optional(),
            prTitle: z.string().max(120).optional()
        }
    }, async (args) => {
        try {
            const response = await axios.post(`${configuration.apiUrl}/cli/bugfix/progress`, { sessionId, ...args }, {
                headers: buildHubRequestHeaders({ Authorization: `Bearer ${getAuthToken()}`, 'Content-Type': 'application/json' }),
                timeout: 180_000
            })
            const message = (response.data as { message?: unknown }).message
            return { content: [{ type: 'text', text: typeof message === 'string' ? message : 'Recorded.' }], isError: false }
        } catch (error) {
            const message = axios.isAxiosError(error)
                ? (error.response?.data as { error?: string } | undefined)?.error ?? error.message
                : error instanceof Error ? error.message : String(error)
            return { content: [{ type: 'text', text: `Failed: ${message}` }], isError: true }
        }
    })
}
