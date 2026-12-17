/**
 * dugong 2.0 F8: pilot-only repository/task memory index instruction.
 *
 * Enabled strictly when the runner injects `DUGONG_TASK_MEMORY_INDEX` for a
 * pilot task session. Non-pilot sessions, standalone CLI sessions, assistants,
 * and bugfix sandboxes never receive this block.
 */

export function readTaskMemoryIndex(
    env: NodeJS.ProcessEnv = process.env
): string | null {
    const raw = env.DUGONG_TASK_MEMORY_INDEX?.trim()
    return raw && raw.length > 0 ? raw : null
}

export function buildTaskMemoryInstruction(indexLines: string, toolName: string): string {
    return [
        'Repository & task memories (pilot):',
        `Saved notes from earlier sessions and corrections for this repository/task. Call "${toolName}" with the entry name when a description applies to your current work:`,
        indexLines
    ].join('\n')
}

export function withTaskMemoryInstruction(
    base: string,
    toolName: string,
    env: NodeJS.ProcessEnv = process.env
): string {
    const indexLines = readTaskMemoryIndex(env)
    if (!indexLines) return base
    const extra = buildTaskMemoryInstruction(indexLines, toolName)
    const trimmed = base.trimEnd()
    return trimmed.length > 0 ? `${trimmed}\n\n${extra}` : extra
}
