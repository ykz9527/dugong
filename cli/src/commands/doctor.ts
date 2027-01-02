import { killRunawayHappyProcesses } from '@/runner/doctor'
import {
    formatRepoDoctorReport,
    parseRepoDoctorArgs,
    runRepoDoctor,
    type RepoDoctorResult
} from '@/runner/repoDoctor'
import { runDoctorCommand } from '@/ui/doctor'
import { runDoctorInlineMedia } from '@/ui/doctorInlineMedia'
import { getInvokedCwd } from '@/utils/invokedCwd'
import type { CommandDefinition } from './types'

type DoctorRepoCliIO = {
    cwd?: string
    runDoctor?: (repoPath: string) => Promise<RepoDoctorResult>
    writeOut?: (line: string) => void
    writeErr?: (line: string) => void
}

async function maybeRunDoctorRepo(
    commandArgs: readonly string[],
    io: DoctorRepoCliIO = {}
): Promise<number | null> {
    const repoArgs = parseRepoDoctorArgs(commandArgs, io.cwd ?? getInvokedCwd())
    if (!repoArgs) {
        return null
    }
    const writeOut = io.writeOut ?? console.log
    const writeErr = io.writeErr ?? console.error
    if (!repoArgs.ok) {
        writeErr(repoArgs.error)
        return 1
    }
    const run = io.runDoctor ?? ((repoPath: string) => runRepoDoctor(repoPath))
    const result: RepoDoctorResult = await run(repoArgs.repoPath)
    writeOut(repoArgs.json ? JSON.stringify(result, null, 2) : formatRepoDoctorReport(result))
    return result.ok ? 0 : 1
}

export async function runDoctorRepoCommandForTests(
    commandArgs: readonly string[],
    io: DoctorRepoCliIO = {}
): Promise<number | null> {
    return maybeRunDoctorRepo(commandArgs, io)
}

export const doctorCommand: CommandDefinition = {
    name: 'doctor',
    requiresRuntimeAssets: true,
    run: async ({ commandArgs }) => {
        if (commandArgs[0] === 'clean') {
            const result = await killRunawayHappyProcesses()
            console.log(`Cleaned up ${result.killed} runaway processes`)
            if (result.errors.length > 0) {
                console.log('Errors:', result.errors)
            }
            process.exit(0)
        }
        if (commandArgs[0] === 'inline-media') {
            const code = await runDoctorInlineMedia()
            process.exit(code)
        }
        const repoExitCode = await maybeRunDoctorRepo(commandArgs)
        if (repoExitCode !== null) {
            process.exit(repoExitCode)
        }
        await runDoctorCommand()
    }
}
