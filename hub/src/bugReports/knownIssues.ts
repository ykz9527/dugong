import type { BugReportClassification } from '@hapi/protocol'

/**
 * Known issues (design §2.2): problems with a standard answer. Triage
 * compares every report with this list first; a match gets the reply below
 * and no fix. Add an entry each time an admin corrects triage the same way
 * twice. Changes go through a PR like any code (and never auto-deploy).
 *
 * `signs` is for the model: what the report or its context tends to show.
 * `reply` goes to the reporter as is: short, no greetings (web/DESIGN.md §8).
 */
export type KnownIssue = {
    id: string
    classification: Exclude<BugReportClassification, 'dugong_bug' | 'unclear'>
    signs: string
    reply: string
}

export const KNOWN_ISSUES: readonly KnownIssue[] = [
    {
        id: 'model-refusal',
        classification: 'model_refusal',
        signs: 'The model refuses or stops answering; messages flagged by a safety filter (e.g. "[frontier_llm]", "usage policy", "refused"); the whole session keeps getting refused after one flagged turn.',
        reply: '模型的安全审核拦下了这段对话，不是 dugong 的问题。在会话设置里换一个旧一点的模型版本，或者新开一个会话。'
    },
    {
        id: 'relay-down',
        classification: 'upstream_outage',
        signs: 'The public relay link does not open or keeps failing; hub logs show the tunnel failing or "continuing without tunnel"; it works on the LAN address.',
        reply: '公网中转服务（relay.hapi.run）现在不通，是上游的问题。局域网地址照常能用；中转恢复后 hub 重启一次就好。'
    },
    {
        id: 'model-service-errors',
        classification: 'upstream_outage',
        signs: 'The agent reports 5xx / overloaded / rate-limited answers from the model provider, for several sessions at once.',
        reply: '模型服务那边出错了，是上游的问题，恢复后重发就好。'
    },
    {
        id: 'quota-exhausted',
        classification: 'quota',
        signs: 'Usage limit reached, quota exhausted, "limit will reset at", 429 from the model provider for one account.',
        reply: '这个账号的额度用完了，到重置时间后就能继续。急的话在会话设置里换一个还有额度的 agent。'
    },
    {
        id: 'two-hubs',
        classification: 'config_or_usage',
        signs: 'A session, task or user exists on one hub (37.1 or 37.2) but not on the other; the reporter looks on the hub they did not start it on.',
        reply: '37.1 和 37.2 是两套 hub，会话和用户各管各的。在开会话的那套 hub 上找。'
    },
    {
        id: 'workspace-paths',
        classification: 'config_or_usage',
        signs: 'Sessions or tasks missing from the list while a workspace user is selected, and their directory is outside that user\'s paths.',
        reply: '任务列表按所选工作区用户的路径过滤。切到「全部」，或者在工作区用户里加上这个目录。'
    }
]
