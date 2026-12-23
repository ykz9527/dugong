import { afterEach, describe, expect, it } from 'vitest'
import * as sessionCitation from '@hapi/protocol/sessionCitation'
import { AGY_ASSISTANT_SYSTEM_PROMPT } from '@/agy/assistantPrompt'
import { getAgySystemPromptAppend } from '@/agy/utils/systemPrompt'
import { ASSISTANT_SYSTEM_PROMPT, setAssistantRole } from '@/claude/assistantRole'
import { getSystemPrompt } from '@/claude/utils/systemPrompt'
import { getCodexSystemPrompt } from '@/codex/utils/systemPrompt'
import { getGrokTitleInstruction } from '@/grok/utils/systemPrompt'
import { getOpencodeNativeToolInstruction, getTitleInstruction } from '@/opencode/utils/systemPrompt'
import * as awaitPrompts from './awaitBackgroundTaskPrompt'
import * as displayPrompts from './displayImagePrompt'
import * as bridgePrompts from './hapiMcpBridgePrompt'

// Agents repeat the names in their prompts back to the person, and a prompt
// that names a tool by an old server name sends the agent to a missing tool.
const FORMER_NAMES = /hapi|pitwall/i

describe('agent prompts', () => {
    afterEach(() => setAssistantRole(null))

    const perAgent = () => ({
        agy: getAgySystemPromptAppend({}),
        agyBugfix: getAgySystemPromptAppend({}, { bugfix: true }),
        claude: getSystemPrompt({}),
        codex: getCodexSystemPrompt({}),
        grok: getGrokTitleInstruction({}),
        opencode: getTitleInstruction({}),
        opencodeNative: getOpencodeNativeToolInstruction({})
    })

    it.each(Object.keys(perAgent()) as Array<keyof ReturnType<typeof perAgent>>)('%s only knows the product as dugong', (agent) => {
        expect(perAgent()[agent]).not.toMatch(FORMER_NAMES)
        setAssistantRole({ workspaceUserId: 'u', addDirs: [] } as unknown as Parameters<typeof setAssistantRole>[0])
        expect(perAgent()[agent]).not.toMatch(FORMER_NAMES)
    })

    it('shared prompt pieces only know the product as dugong', () => {
        const pieces = [awaitPrompts, displayPrompts, bridgePrompts, sessionCitation]
            .flatMap((module) => Object.values(module) as unknown[])
            .filter((value): value is string => typeof value === 'string')
        for (const text of [...pieces, ASSISTANT_SYSTEM_PROMPT, AGY_ASSISTANT_SYSTEM_PROMPT]) {
            expect(text).not.toMatch(FORMER_NAMES)
        }
    })
})
