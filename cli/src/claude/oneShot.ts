import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OneShotPromptRequest, OneShotPromptRpcResult } from '@hapi/protocol/apiTypes'
import { runAgyOneShot } from '@/agy/oneShot'
import { query } from './sdk/query'
import type { SDKUserMessage } from './sdk/types'
import { logger } from '@/ui/logger'

// Under the hub's RPC timeout, so the hub gets our error rather than a bare timeout.
const ONE_SHOT_TIMEOUT_MS = 150_000

// Sent as a stream-json user message, not argv: a prompt starting with `-`
// would be parsed as an option.
async function* promptInput(prompt: string): AsyncIterable<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: prompt } }
}

type OneShotResultMessage = {
    type: string
    result?: unknown
    subtype?: unknown
    is_error?: unknown
    errors?: unknown
}

/**
 * Extract the text payload from an SDK stream message. Returns null for
 * non-result events and throws when the CLI signals an error result (e.g.
 * quota exhaustion or execution failure) instead of returning error prose as
 * a model answer.
 */
export function extractOneShotResult(message: OneShotResultMessage): string | null {
    if (message.type !== 'result') return null
    const text = typeof message.result === 'string' ? message.result.trim() : ''
    const subtype = typeof message.subtype === 'string' ? message.subtype : undefined
    const isError = message.is_error === true || (subtype !== undefined && subtype !== 'success')
    if (isError) {
        const errorList = Array.isArray(message.errors)
            ? message.errors.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            : []
        const detail = text || errorList.join('; ') || `One-shot prompt failed (${subtype ?? 'error'})`
        throw new Error(detail)
    }
    if (text) return message.result as string
    throw new Error(`One-shot prompt returned no text (${subtype ?? 'unknown'})`)
}

/**
 * One prompt, one answer: CLI with every built-in tool and every MCP server
 * off, nothing persisted, in an empty temp directory that is removed
 * afterwards. The prompt may carry untrusted text (a bug report); without
 * tools there is nothing it can make the model do but write text.
 */
export async function runClaudeOneShot(opts: { system: string; prompt: string; model?: string }): Promise<string> {
    const cwd = await mkdtemp(join(tmpdir(), 'dugong-oneshot-'))
    const abortController = new AbortController()
    const timeout = setTimeout(() => abortController.abort(), ONE_SHOT_TIMEOUT_MS)
    try {
        const run = query({
            prompt: promptInput(opts.prompt),
            options: {
                cwd,
                model: opts.model,
                maxTurns: 1,
                customSystemPrompt: opts.system,
                additionalArgs: ['--no-session-persistence', '--tools', '', '--strict-mcp-config'],
                abort: abortController.signal
            }
        })
        for await (const message of run) {
            const text = extractOneShotResult(message)
            if (text !== null) return text
        }
        throw new Error('One-shot prompt exited without a result')
    } catch (error) {
        if (abortController.signal.aborted) throw new Error('One-shot prompt timed out')
        throw error
    } finally {
        clearTimeout(timeout)
        abortController.abort()
        await rm(cwd, { recursive: true, force: true }).catch(() => {})
    }
}

export async function answerOneShotRpc(opts: OneShotPromptRequest): Promise<OneShotPromptRpcResult> {
    try {
        const text = opts.flavor === 'agy'
            ? await runAgyOneShot(opts)
            : await runClaudeOneShot(opts)
        return { text }
    } catch (error) {
        logger.debug('[oneShot] failed', error)
        return { error: error instanceof Error ? error.message : String(error) }
    }
}
