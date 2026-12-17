/**
 * Pilot-only lightweight instruction for `report_progress` and `submit_handoff`.
 *
 * Enabled strictly when the runner launches a dugong 2.0 pilot task session
 * (`DUGONG_PILOT_HANDOFF=1`). Non-pilot sessions, standalone CLI sessions,
 * task assistants, and bugfix sandboxes never receive this text.
 */

export function isPilotHandoffEnabled(
    env: NodeJS.ProcessEnv = process.env
): boolean {
    const raw = env.DUGONG_PILOT_HANDOFF?.trim().toLowerCase()
    return raw === '1' || raw === 'true'
}

export function buildPilotHandoffInstruction(
    toolName: string,
    progressToolName: string = toolName.replace(/submit_handoff$/, 'report_progress')
): string {
    return [
        'Task progress & handoff (pilot):',
        `For multi-step work, call "${progressToolName}" at major milestones with a short phase label (and optional 0-100 percent) so the task list reflects what you are doing.`,
        `When your changes are verified and ready for human review, call "${toolName}" once with concise changes, acceptance checks (marking open decisions as "question"), and any evidence (test summaries, local screenshotPaths, or a dugong-verify evidenceDir). Skip it for plain Q&A turns with no changes to review.`
    ].join('\n')
}

export function withPilotHandoffInstruction(
    base: string,
    toolName: string,
    env: NodeJS.ProcessEnv = process.env
): string {
    if (!isPilotHandoffEnabled(env)) return base
    const extra = buildPilotHandoffInstruction(toolName)
    const trimmed = base.trimEnd()
    return trimmed.length > 0 ? `${trimmed}\n\n${extra}` : extra
}
