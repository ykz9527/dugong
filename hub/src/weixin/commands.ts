/**
 * Fast-path command parser for Weixin inbound messages.
 *
 * Commands execute with zero LLM latency/cost. Free-form sentences that do not
 * strictly match a command are returned as `null` and forwarded to the user's
 * personal assistant session.
 */

export type ParsedWeixinCommand =
    | { kind: 'help' }
    | { kind: 'status' }
    | { kind: 'pending' }
    | { kind: 'proposals' }
    | { kind: 'mute'; durationMs: number; label: string }
    | { kind: 'unmute' }
    | { kind: 'approve'; index: number | null; remember: boolean }
    | { kind: 'deny'; index: number | null }
    | { kind: 'approve_proposal'; index: number | null }
    | { kind: 'reject_proposal'; index: number | null; note: string | null }
    | { kind: 'keep_question'; index: number | null }
    | { kind: 'override_question'; index: number | null; answer: string }

function parseDurationSpec(raw: string): { durationMs: number; label: string } | null {
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed) {
        return { durationMs: 2 * 60 * 60_000, label: '2 小时' }
    }
    const match = trimmed.match(/^(\d+)\s*(m|min|分钟|分|h|hr|小时|时|d|day|天)$/)
    if (!match) return null
    const value = Number.parseInt(match[1], 10)
    if (!Number.isFinite(value) || value <= 0) return null
    const unit = match[2]
    if (unit === 'm' || unit === 'min' || unit === '分钟' || unit === '分') {
        const clamped = Math.min(value, 24 * 60)
        return { durationMs: clamped * 60_000, label: `${clamped} 分钟` }
    }
    if (unit === 'h' || unit === 'hr' || unit === '小时' || unit === '时') {
        const clamped = Math.min(value, 72)
        return { durationMs: clamped * 60 * 60_000, label: `${clamped} 小时` }
    }
    const clamped = Math.min(value, 7)
    return { durationMs: clamped * 24 * 60 * 60_000, label: `${clamped} 天` }
}

function parseOptionalIndex(raw?: string): number | null {
    if (!raw) return null
    const digits = raw.replace(/^#/, '').trim()
    if (!digits) return null
    const n = Number.parseInt(digits, 10)
    return Number.isFinite(n) && n > 0 ? n : null
}

export function parseWeixinCommand(rawText: string): ParsedWeixinCommand | null {
    const text = rawText.trim()
    if (!text) return null

    if (/^(\/help|help|帮助)$/i.test(text)) {
        return { kind: 'help' }
    }
    if (/^(\/status|status|状态)$/i.test(text)) {
        return { kind: 'status' }
    }
    if (/^(\/pending|pending|待处理)$/i.test(text)) {
        return { kind: 'pending' }
    }
    if (/^(\/proposals|proposals|提案)$/i.test(text)) {
        return { kind: 'proposals' }
    }
    if (/^(\/unmute|unmute|恢复提醒|取消静音)$/i.test(text)) {
        return { kind: 'unmute' }
    }

    const muteMatch = text.match(/^(?:\/mute|mute|静音)(?:\s+(.+))?$/i)
    if (muteMatch) {
        const parsed = parseDurationSpec(muteMatch[1] ?? '')
        if (parsed) {
            return { kind: 'mute', durationMs: parsed.durationMs, label: parsed.label }
        }
    }

    const approveProposalMatch = text.match(/^(?:\/approve-proposal|approve-proposal|批准提案|同意提案)(?:\s*#?(\d+))?$/i)
    if (approveProposalMatch) {
        return { kind: 'approve_proposal', index: parseOptionalIndex(approveProposalMatch[1]) }
    }

    const rejectProposalMatch = text.match(/^(?:\/reject-proposal|reject-proposal|驳回提案|拒绝提案)([\s\S]*)$/i)
    if (rejectProposalMatch) {
        const tail = rejectProposalMatch[1]
        if (tail.length === 0 || /^[\s#]/.test(tail)) {
            const trimmedTail = tail.trim()
            if (!trimmedTail) {
                return { kind: 'reject_proposal', index: null, note: null }
            }
            const hashIndexMatch = trimmedTail.match(/^#(\d+)(?:\s+([\s\S]+))?$/)
            if (hashIndexMatch) {
                return {
                    kind: 'reject_proposal',
                    index: parseOptionalIndex(hashIndexMatch[1]),
                    note: hashIndexMatch[2]?.trim() || null
                }
            }
            const bareIndexMatch = trimmedTail.match(/^(\d+)(?:\s+([\s\S]+))?$/)
            if (bareIndexMatch) {
                return {
                    kind: 'reject_proposal',
                    index: parseOptionalIndex(bareIndexMatch[1]),
                    note: bareIndexMatch[2]?.trim() || null
                }
            }
            return {
                kind: 'reject_proposal',
                index: null,
                note: trimmedTail
            }
        }
    }

    const rememberMatch = text.match(/^(?:允许并记住|批准并记住|永久允许)(?:\s*#?(\d+))?$/)
    if (rememberMatch) {
        return { kind: 'approve', index: parseOptionalIndex(rememberMatch[1]), remember: true }
    }

    const approveMatch = text.match(/^(?:批准|允许|通过|同意|approve|yes)(?:\s*#?(\d+))?$/i)
    if (approveMatch) {
        return { kind: 'approve', index: parseOptionalIndex(approveMatch[1]), remember: false }
    }

    const denyMatch = text.match(/^(?:拒绝|驳回|不同意|deny|no)(?:\s*#?(\d+))?$/i)
    if (denyMatch) {
        return { kind: 'deny', index: parseOptionalIndex(denyMatch[1]) }
    }

    const keepMatch = text.match(/^(?:保持|就这样|确认决定|keep)(?:\s*#?(\d+))?$/i)
    if (keepMatch) {
        return { kind: 'keep_question', index: parseOptionalIndex(keepMatch[1]) }
    }

    const overrideMatch = text.match(/^(?:改选|改成|改为)\s*(?:#(\d+)\s+)?(.+)$/)
    if (overrideMatch) {
        const answer = overrideMatch[2].trim()
        if (answer) {
            return {
                kind: 'override_question',
                index: parseOptionalIndex(overrideMatch[1]),
                answer
            }
        }
    }

    return null
}

export function formatWeixinHelpText(): string {
    return [
        'dugong 个人助手微信指令：',
        '• 直接发文字、语音（需转文字）、图片、文件或视频：与你的个人助手对话控制任务',
        '• /status 或 状态：查看阻塞、待处理、目标与主动提案概览',
        '• /pending 或 待处理：列出当前待审批权限、助手待答与副主厨主动提案',
        '• /proposals 或 提案：列出当前待拍板的副主厨主动提案（带 #编号）',
        '• 批准提案 #1 / 驳回提案 #1 [理由]：一键执行或驳回主动提案（仅 1 条时可省略编号）',
        '• 批准 #1 / 允许并记住 #1 / 拒绝 #1：直接处理权限请求（仅 1 条时可省略编号）',
        '• 保持 #1 / 改选 #1 <答案或选项序号>：直接确认或改选助手待答决策',
        '• /mute 2h / /unmute：临时静音或恢复异常与提案主动汇报'
    ].join('\n')
}
