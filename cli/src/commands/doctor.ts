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
        const repoArgs = parseRepoDoctorArgs(commandArgs, getInvokedCwd())
        if (repoArgs) {
            if (!repoArgs.ok) {
                console.error(repoArgs.error)
                process.exit(1)
            }
            const result: RepoDoctorResult = await runRepoDoctor(repoArgs.repoPath)
            console.log(repoArgs.json ? JSON.stringify(result, null, 2) : formatRepoDoctorReport(result))
            process.exit(result.ok ? 0 : 1)
        }
        await runDoctorCommand()
    }
}
