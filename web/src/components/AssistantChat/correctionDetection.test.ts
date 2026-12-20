// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import {
    CORRECTION_HINT_RECENT_WINDOW,
    correctionHintKey,
    loadDismissedCorrectionHints,
    looksLikeCorrectionMessage,
    saveDismissedCorrectionHint,
    shouldShowCorrectionHint
} from './correctionDetection'

describe('looksLikeCorrectionMessage', () => {
    it('detects Chinese corrections and reusable conventions', () => {
        const positives = [
            '以后实验输出都放 /mnt/yk-pro-taskflow/，不要改动 /home/fdse/yk 里的原文件',
            '以后前端组件别写死 rgba，颜色统一从 web/DESIGN.md 取',
            '不对，这里应该走 /proc 直接读，不要用 ps 命令',
            '记住，不要擅自部署到 37.1 线上',
            '下次跑实验默认原地运行，不用 worktree',
            '不要用文字，用图片教我如何使用',
            '漏了更新 zh-CN.ts 的翻译，下次改文案要中英文一起改',
            '原则上不要改共享 main，先开 PR 等 CI 全绿'
        ]
        for (const sample of positives) {
            expect(looksLikeCorrectionMessage(sample), sample).toBe(true)
        }
    })

    it('detects English corrections and standing rules', () => {
        const positives = [
            "Don't hardcode rgba colors, always use --app-* tokens instead",
            'From now on run typecheck before opening a PR',
            'Wrong folder — write outputs to /mnt/out instead of /home',
            'Prefer bun test over jest for unit specs'
        ]
        for (const sample of positives) {
            expect(looksLikeCorrectionMessage(sample), sample).toBe(true)
        }
    })

    it('ignores short replies, casual chat, pure questions, commands, and long prompts', () => {
        const negatives = [
            '',
            '继续',
            '可以',
            '不对',
            '升级部署',
            '/compact',
            '$deck-toolkit',
            '这样写对不对？',
            '不错，看起来挺好的',
            '不用了，就这样挺好',
            '为什么不用 git worktree 了？',
            'DUGONG_PILOT_USERS是什么。 ast-grep是干嘛的。',
            '这种分类是什么情况 怎么判断的？ 会不会太固定了',
            '我添加了 后续再看效果吧，另外“标为纠正”这个功能我没理解怎么用的',
            'A可以，不过可以不叫记成规矩，这个太硬了，沉淀经验会不会好点。',
            'Can you explain how this works?',
            'Sounds good, please go ahead and deploy.',
            '```ts\nconst wrong = 1\n```',
            '不要改这行。'.repeat(120)
        ]
        for (const sample of negatives) {
            expect(looksLikeCorrectionMessage(sample), sample).toBe(false)
        }
    })
})

describe('shouldShowCorrectionHint', () => {
    const sample = '以后实验输出都放 /mnt/yk-pro-taskflow/，不要改动原文件'

    it('skips the initial prompt of a session', () => {
        expect(shouldShowCorrectionHint({
            text: sample,
            messageIndex: 0,
            threadLength: 2,
            hasMoreMessages: false
        })).toBe(false)
    })

    it('shows on recent follow-up corrections and hides on older scrollback', () => {
        expect(shouldShowCorrectionHint({
            text: sample,
            messageIndex: 3,
            threadLength: 4,
            hasMoreMessages: false
        })).toBe(true)

        expect(shouldShowCorrectionHint({
            text: sample,
            messageIndex: 2,
            threadLength: 2 + CORRECTION_HINT_RECENT_WINDOW + 1,
            hasMoreMessages: false
        })).toBe(false)
    })

    it('skips failed or sending messages', () => {
        expect(shouldShowCorrectionHint({
            text: sample,
            messageIndex: 2,
            threadLength: 3,
            hasMoreMessages: false,
            status: 'failed'
        })).toBe(false)
        expect(shouldShowCorrectionHint({
            text: sample,
            messageIndex: 2,
            threadLength: 3,
            hasMoreMessages: false,
            status: 'sending'
        })).toBe(false)
    })
})

describe('dismissed correction hints storage', () => {
    beforeEach(() => {
        window.localStorage.clear()
    })

    it('persists dismissed message keys per session', () => {
        const key = correctionHintKey('s-1', 'm-2')
        expect(loadDismissedCorrectionHints().has(key)).toBe(false)
        const updated = saveDismissedCorrectionHint(key)
        expect(updated.has(key)).toBe(true)
        expect(loadDismissedCorrectionHints().has(key)).toBe(true)
    })
})
