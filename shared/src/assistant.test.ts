import { describe, expect, it } from 'bun:test'
import {
    ASSISTANT_HEARTBEAT_OK_TOKEN,
    ASSISTANT_PROACTIVE_MARKER,
    assistantProactiveSummary,
    assistantSystemNoticeKind,
    isProactiveHeartbeatSilentReply,
    isProactiveHeartbeatSilentReplyPrefix
} from './assistant'

describe('proactive assistant heartbeat reply helpers', () => {
    it('recognizes silent HEARTBEAT_OK replies with optional punctuation or markdown wrapping', () => {
        expect(isProactiveHeartbeatSilentReply(ASSISTANT_HEARTBEAT_OK_TOKEN)).toBe(true)
        expect(isProactiveHeartbeatSilentReply('**HEARTBEAT_OK**')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('HEARTBEAT_OK。')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('  `HEARTBEAT_OK`.  ')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('**HEARTBEAT_OK** ✓')).toBe(true)
        expect(isProactiveHeartbeatSilentReply('「HEARTBEAT_OK」')).toBe(true)
    })

    it('rejects empty, overly long, or substantive replies', () => {
        expect(isProactiveHeartbeatSilentReply('')).toBe(false)
        expect(isProactiveHeartbeatSilentReply('   ')).toBe(false)
        expect(isProactiveHeartbeatSilentReply('HEART')).toBe(false)
        expect(isProactiveHeartbeatSilentReply('HEARTBEAT_OK, wait task-1 stalled')).toBe(false)
        expect(isProactiveHeartbeatSilentReply('已提交提案\nHEARTBEAT_OK')).toBe(false)
        expect(isProactiveHeartbeatSilentReply(`${' '.repeat(2)}HEARTBEAT_OK${'.'.repeat(40)}`)).toBe(false)
    })

    it('matches streaming prefixes of silent HEARTBEAT_OK replies and rejects substantive starts', () => {
        expect(isProactiveHeartbeatSilentReplyPrefix('')).toBe(true)
        expect(isProactiveHeartbeatSilentReplyPrefix('**')).toBe(true)
        expect(isProactiveHeartbeatSilentReplyPrefix('**HEART')).toBe(true)
        expect(isProactiveHeartbeatSilentReplyPrefix('HEARTBEAT_')).toBe(true)
        expect(isProactiveHeartbeatSilentReplyPrefix('**HEARTBEAT_OK*')).toBe(true)
        expect(isProactiveHeartbeatSilentReplyPrefix('HEARTBEAT_OK。')).toBe(true)

        expect(isProactiveHeartbeatSilentReplyPrefix('Hello')).toBe(false)
        expect(isProactiveHeartbeatSilentReplyPrefix('发现 1 个异常任务')).toBe(false)
        expect(isProactiveHeartbeatSilentReplyPrefix('HEARTBEAT_OK，需要关注')).toBe(false)
    })

    it('classifies proactive notices without affecting other system notices', () => {
        expect(assistantSystemNoticeKind(`${ASSISTANT_PROACTIVE_MARKER} 周期心跳巡检\n细节`)).toBe('proactive')
        expect(assistantProactiveSummary(`${ASSISTANT_PROACTIVE_MARKER} 事件巡检（1 条信号）\n细节`)).toBe('事件巡检（1 条信号）')
        expect(assistantSystemNoticeKind('[dugong:answer-changed] 问题 → 答案')).toBe('answer')
        expect(assistantSystemNoticeKind('[dugong:curate-memory]')).toBe('curate')
        expect(assistantSystemNoticeKind('/compact')).toBe('compact')
        expect(assistantSystemNoticeKind('<task-context>task-1</task-context>\n请帮我看看')).toBeNull()
    })
})
