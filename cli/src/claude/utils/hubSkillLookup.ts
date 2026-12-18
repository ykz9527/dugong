import axios from 'axios'
import { CliResolveSkillResponseSchema, type CliResolvedSkill } from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { logger } from '@/ui/logger'

/**
 * Fallback lookup for Hub-synced team and personal skill repositories
 * (`POST /cli/skills/resolve`, F9). Called only after local project/machine
 * skill resolution finds no match, keeping local/project precedence intact.
 */
export async function resolveHubSkill(sessionId: string, name: string): Promise<CliResolvedSkill | null> {
    if (!sessionId) return null
    const token = getAuthToken()
    if (!token) return null

    try {
        const response = await axios.post(
            `${configuration.apiUrl}/cli/skills/resolve`,
            { sessionId, name },
            {
                headers: buildHubRequestHeaders({
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                }),
                timeout: 10_000
            }
        )
        const parsed = CliResolveSkillResponseSchema.safeParse(response.data)
        return parsed.success ? parsed.data.skill : null
    } catch (error) {
        if (axios.isAxiosError(error) && error.response?.status === 400) {
            const detail = (error.response.data as { error?: string } | undefined)?.error
            if (detail) throw new Error(detail)
        }
        logger.debug('[hubSkillLookup] Hub skill fallback failed:', error)
        return null
    }
}
