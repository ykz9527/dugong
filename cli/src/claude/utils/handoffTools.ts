import axios from 'axios'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { z } from 'zod'
import {
    HANDOFF_MAX_ASSET_BYTES,
    TaskHandoffCheckSchema,
    TaskHandoffEvidenceSchema,
    type SubmitTaskHandoffAsset,
    type SubmitTaskHandoffRequest,
    type TaskHandoff,
    type TaskHandoffCheck,
    type TaskHandoffEvidence
} from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { detectImageMimeType, readBoundedRegularFile } from '@/modules/common/generatedImages'

/**
 * dugong 2.0 handoff submission tool (`submit_handoff`).
 *
 * Agents call this when ready for human sign-off on a pilot card: what changed,
 * how each requirement was verified (or `?` for open decisions), and optional
 * screenshot paths / `dugong-verify` evidence directory.
 */
export const HANDOFF_TOOL_NAMES = ['submit_handoff'] as const

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const MAX_SCREENSHOTS = 8

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean }

export type HandoffToolRegistrar = {
    registerTool: (
        name: string,
        config: { title: string; description: string; inputSchema: Record<string, z.ZodTypeAny> },
        handler: (args: Record<string, unknown>) => Promise<ToolResult>
    ) => void
}

const VerifyEvidenceJsonSchema = z.object({
    ok: z.boolean().optional(),
    screenshots: z.array(z.object({
        name: z.string().optional(),
        path: z.string(),
        route: z.string().optional()
    })).optional(),
    assertions: z.array(z.object({
        kind: z.string().optional(),
        target: z.string().optional(),
        ok: z.boolean().optional()
    })).optional()
})

async function readScreenshotAsset(filePath: string, label?: string, summary?: string): Promise<SubmitTaskHandoffAsset> {
    const bytes = await readBoundedRegularFile(filePath, HANDOFF_MAX_ASSET_BYTES)
    const mime = detectImageMimeType(bytes)
    if (!mime || !ALLOWED_MIMES.has(mime)) {
        throw new Error(`Unsupported screenshot format for ${filePath} (allowed: PNG, JPEG, WebP)`)
    }
    return {
        label: (label?.trim() || basename(filePath)).slice(0, 200),
        ...(summary ? { summary: summary.slice(0, 600) } : {}),
        mimeType: mime as SubmitTaskHandoffAsset['mimeType'],
        content: bytes.toString('base64')
    }
}

/**
 * Ingest screenshots and assertion summary from a `dugong-verify` evidence directory
 * (containing `evidence.json`). Rejects any screenshot path escaping `evidenceDir`.
 */
export async function loadVerifyEvidenceDir(evidenceDir: string): Promise<{
    screenshots: SubmitTaskHandoffAsset[]
    evidence: TaskHandoffEvidence[]
}> {
    const absDir = resolve(evidenceDir)
    const manifestPath = resolve(absDir, 'evidence.json')
    if (!existsSync(manifestPath)) {
        throw new Error(`evidence.json not found in ${absDir}`)
    }
    const raw = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
    const parsed = VerifyEvidenceJsonSchema.safeParse(raw)
    if (!parsed.success) {
        throw new Error(`Invalid evidence.json in ${absDir}`)
    }

    const screenshots: SubmitTaskHandoffAsset[] = []
    for (const shot of parsed.data.screenshots ?? []) {
        if (screenshots.length >= MAX_SCREENSHOTS) break
        const candidate = isAbsolute(shot.path) ? resolve(shot.path) : resolve(absDir, shot.path)
        const rel = relative(absDir, candidate)
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
        if (!existsSync(candidate)) continue
        screenshots.push(await readScreenshotAsset(candidate, shot.name || basename(candidate), shot.route))
    }

    const evidence: TaskHandoffEvidence[] = []
    const assertions = parsed.data.assertions ?? []
    if (assertions.length > 0) {
        const passedCount = assertions.filter((item) => item.ok === true).length
        evidence.push({
            kind: 'test',
            label: `dugong-verify assertions (${passedCount}/${assertions.length})`,
            summary: parsed.data.ok === false ? 'Some verification assertions failed' : 'All verification assertions passed',
            passed: passedCount === assertions.length && parsed.data.ok !== false
        })
    }

    return { screenshots, evidence }
}

export type BuildHandoffInput = {
    sessionId: string
    headSha?: string
    changes: string[]
    checks?: TaskHandoffCheck[]
    evidence?: TaskHandoffEvidence[]
    screenshotPaths?: Array<string | { path: string; label?: string; summary?: string }>
    evidenceDir?: string
}

export async function buildHandoffPayload(input: BuildHandoffInput): Promise<SubmitTaskHandoffRequest> {
    const screenshots: SubmitTaskHandoffAsset[] = []
    const evidence: TaskHandoffEvidence[] = [...(input.evidence ?? [])]

    if (input.evidenceDir) {
        const fromVerify = await loadVerifyEvidenceDir(input.evidenceDir)
        screenshots.push(...fromVerify.screenshots)
        evidence.push(...fromVerify.evidence)
    }

    for (const entry of input.screenshotPaths ?? []) {
        if (screenshots.length >= MAX_SCREENSHOTS) break
        if (typeof entry === 'string') {
            screenshots.push(await readScreenshotAsset(entry))
        } else {
            screenshots.push(await readScreenshotAsset(entry.path, entry.label, entry.summary))
        }
    }

    return {
        sessionId: input.sessionId,
        ...(input.headSha ? { headSha: input.headSha } : {}),
        changes: input.changes,
        checks: input.checks ?? [],
        evidence,
        ...(screenshots.length > 0 ? { screenshots } : {})
    }
}

export async function submitTaskHandoff(payload: SubmitTaskHandoffRequest): Promise<TaskHandoff> {
    const response = await axios.post(`${configuration.apiUrl}/cli/tasks/handoff`, payload, {
        headers: buildHubRequestHeaders({
            Authorization: `Bearer ${getAuthToken()}`,
            'Content-Type': 'application/json'
        }),
        timeout: 60_000
    })
    return (response.data as { handoff: TaskHandoff }).handoff
}

export function registerHandoffTools(mcp: HandoffToolRegistrar, sessionId: string): void {
    mcp.registerTool('submit_handoff', {
        title: 'Submit Task Handoff',
        description: [
            'Submit a structured handoff card for the current task when ready for human review.',
            'Include concise `changes` (what changed), `checks` (each requirement from the task prompt marked `pass`, `question` when a human decision is needed, or `fail`),',
            'optional `evidence` items (test summaries, logs, links), and optional local `screenshotPaths` or a `dugong-verify` `evidenceDir` containing `evidence.json`.'
        ].join(' '),
        inputSchema: {
            changes: z.array(z.string().trim().min(1).max(300)).min(1).max(20).describe('Concise list of changes made'),
            checks: z.array(TaskHandoffCheckSchema).max(30).optional().describe('Acceptance checks matching task requirements (`pass`, `question`, or `fail`)'),
            evidence: z.array(TaskHandoffEvidenceSchema).max(20).optional().describe('Non-image evidence items such as test runs, logs, or links'),
            screenshotPaths: z.array(z.union([
                z.string().min(1),
                z.object({
                    path: z.string().min(1),
                    label: z.string().max(200).optional(),
                    summary: z.string().max(600).optional()
                })
            ])).max(MAX_SCREENSHOTS).optional().describe('Local PNG/JPEG/WebP screenshot paths to attach'),
            evidenceDir: z.string().min(1).optional().describe('Path to a dugong-verify evidence directory containing evidence.json'),
            headSha: z.string().trim().min(7).max(40).optional().describe('Git commit SHA this handoff describes')
        }
    }, async (args) => {
        try {
            const payload = await buildHandoffPayload({
                sessionId,
                changes: args.changes as string[],
                checks: args.checks as TaskHandoffCheck[] | undefined,
                evidence: args.evidence as TaskHandoffEvidence[] | undefined,
                screenshotPaths: args.screenshotPaths as BuildHandoffInput['screenshotPaths'],
                evidenceDir: typeof args.evidenceDir === 'string' ? args.evidenceDir : undefined,
                headSha: typeof args.headSha === 'string' ? args.headSha : undefined
            })
            const handoff = await submitTaskHandoff(payload)
            return {
                content: [{
                    type: 'text',
                    text: `Submitted handoff v${handoff.version} (${handoff.changes.length} changes, ${handoff.checks.length} checks, ${handoff.evidence.length} evidence).`
                }],
                isError: false
            }
        } catch (error) {
            const message = axios.isAxiosError(error)
                ? (error.response?.data as { error?: string } | undefined)?.error ?? error.message
                : error instanceof Error ? error.message : String(error)
            return {
                content: [{ type: 'text', text: `Failed to submit handoff: ${message}` }],
                isError: true
            }
        }
    })
}
