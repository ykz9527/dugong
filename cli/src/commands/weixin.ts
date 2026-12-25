import axios from 'axios'
import chalk from 'chalk'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import type {
    WeixinBindingResponse,
    WeixinLoginStartResponse,
    WeixinLoginStatusResponse,
    WeixinTestMessageResponse
} from '@hapi/protocol'
import { configuration } from '@/configuration'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { initializeToken } from '@/ui/tokenInit'
import type { CommandDefinition } from './types'

type CliWorkspaceUserItem = {
    id: string
    name: string
    paths: string[]
    weixinStatus: string | null
}

type CliWeixinUsersResponse = {
    namespace: string
    users: CliWorkspaceUserItem[]
}

export type ParsedWeixinArgs = {
    subcommand: 'login' | 'status' | 'test' | 'logout' | 'help'
    user?: string
    force: boolean
}

export function parseWeixinArgs(args: string[]): ParsedWeixinArgs {
    const first = args[0]
    let subcommand: ParsedWeixinArgs['subcommand'] = 'help'
    let startIdx = 0

    if (!first || first === 'help' || first === '--help' || first === '-h') {
        return { subcommand: 'help', force: false }
    }
    if (first === 'login' || first === 'install' || first === 'bind') {
        subcommand = 'login'
        startIdx = 1
    } else if (first === 'status' || first === 'test' || first === 'logout' || first === 'unbind') {
        subcommand = first === 'unbind' ? 'logout' : first
        startIdx = 1
    } else if (first.startsWith('-')) {
        subcommand = 'login'
        startIdx = 0
    } else {
        throw new Error(`未知子命令：${first}（可用：login / status / test / logout）`)
    }

    let user: string | undefined
    let force = false
    for (let i = startIdx; i < args.length; i++) {
        const arg = args[i]!
        if (arg === '--help' || arg === '-h') {
            return { subcommand: 'help', force: false }
        }
        if (arg === '--force' || arg === '-f') {
            force = true
            continue
        }
        if (arg === '--user' || arg === '-u') {
            const val = args[++i]
            if (!val) throw new Error('--user 需要提供工作区用户名称或 ID')
            user = val.trim()
            continue
        }
        if (arg.startsWith('--user=')) {
            const val = arg.slice('--user='.length).trim()
            if (!val) throw new Error('--user 不能为空')
            user = val
            continue
        }
        throw new Error(`无法识别的参数：${arg}`)
    }

    return { subcommand, user, force }
}

function showHelp(): void {
    console.log(`
${chalk.bold('dugong weixin')} - 扫码将微信连接到你的 dugong 个人助手

${chalk.bold('用法:')}
  dugong weixin login [--user <名称|ID>] [--force]   终端扫码绑定微信（免重启 Hub）
  dugong weixin status [--user <名称|ID>]            查看绑定与 24h 推送窗口状态
  dugong weixin test [--user <名称|ID>]              发送一条微信测试消息
  dugong weixin logout [--user <名称|ID>]            解绑当前用户的微信通道

${chalk.bold('说明:')}
  • 长轮询与异常汇报常驻 Hub 运行，关闭本终端后依然在线。
  • 认证复用当前 DUGONG_API_URL 与 CLI_API_TOKEN（或 ~/.dugong/settings.json）。
`)
}

function apiHeaders(): Record<string, string> {
    return buildHubRequestHeaders({
        Authorization: `Bearer ${getAuthToken()}`,
        'Content-Type': 'application/json'
    })
}

function extractErrorMessage(error: unknown): string {
    if (axios.isAxiosError(error)) {
        const data = error.response?.data as { error?: string } | undefined
        if (data?.error) return data.error
        return error.message
    }
    return error instanceof Error ? error.message : String(error)
}

export function resolveWorkspaceUserSelection(
    users: readonly CliWorkspaceUserItem[],
    selector?: string
): CliWorkspaceUserItem | 'need_prompt' {
    if (users.length === 0) {
        throw new Error('当前工作区尚未创建用户，请先在 dugong 网页端创建工作区用户后再绑定微信。')
    }
    if (selector) {
        const exactId = users.find((u) => u.id === selector)
        if (exactId) return exactId
        const lower = selector.toLowerCase()
        const exactName = users.filter((u) => u.name.toLowerCase() === lower)
        if (exactName.length === 1) return exactName[0]!
        if (exactName.length > 1) {
            throw new Error(`找到多个名为「${selector}」的工作区用户，请改用 --user <完整ID> 指定。`)
        }
        throw new Error(`未找到名为或 ID 为「${selector}」的工作区用户。`)
    }
    if (users.length === 1) {
        return users[0]!
    }
    return 'need_prompt'
}

async function pickWorkspaceUser(selector?: string): Promise<{ namespace: string; user: CliWorkspaceUserItem }> {
    const resp = await axios.get<CliWeixinUsersResponse>(
        `${configuration.apiUrl}/cli/weixin/users`,
        { headers: apiHeaders(), timeout: 15_000 }
    )
    const { namespace, users } = resp.data
    const resolved = resolveWorkspaceUserSelection(users, selector)
    if (resolved !== 'need_prompt') {
        return { namespace, user: resolved }
    }
    if (!process.stdin.isTTY) {
        const list = users.map((u) => `  - ${u.name} (${u.id})`).join('\n')
        throw new Error(`当前 namespace (${namespace}) 下有多个工作区用户，请使用 --user 指定：\n${list}`)
    }

    console.log(chalk.gray(`Hub: ${configuration.apiUrl} (namespace: ${namespace})`))
    console.log('检测到多位工作区用户，请选择要绑定的个人助手：')
    users.forEach((u, idx) => {
        const statusTag = u.weixinStatus ? chalk.gray(` [${u.weixinStatus}]`) : ''
        const pathHint = u.paths[0] ? chalk.gray(` (${u.paths[0]})`) : ''
        console.log(`  ${idx + 1}. ${chalk.bold(u.name)}${pathHint}${statusTag}`)
    })

    const rl = readline.createInterface({ input, output })
    try {
        const raw = (await rl.question(chalk.cyan('输入序号 (默认 1): '))).trim()
        const idx = raw ? Number.parseInt(raw, 10) : 1
        if (!Number.isFinite(idx) || idx < 1 || idx > users.length) {
            throw new Error('无效序号')
        }
        return { namespace, user: users[idx - 1]! }
    } finally {
        rl.close()
    }
}

function renderQrBlock(qrcodeUrl: string, qrcodeTerminal?: string): void {
    console.log('')
    if (qrcodeTerminal) {
        console.log(qrcodeTerminal)
    }
    console.log(chalk.gray('若终端二维码无法识别，可在浏览器打开备用链接：'))
    console.log(chalk.underline(qrcodeUrl))
    console.log('')
}

async function runLogin(userArg?: string, force = false): Promise<void> {
    const { namespace, user } = await pickWorkspaceUser(userArg)
    console.log(chalk.gray(`目标个人助手：${user.name} (namespace: ${namespace})`))
    console.log('正在向微信申请绑定二维码…')

    const startResp = await axios.post<WeixinLoginStartResponse>(
        `${configuration.apiUrl}/cli/weixin/login/start`,
        { workspaceUserId: user.id, force },
        { headers: apiHeaders(), timeout: 30_000 }
    )
    const started = startResp.data
    let lastQrUrl = started.qrcodeUrl
    let lastStatus = started.status

    console.log(chalk.bold(`请用手机微信扫描以下二维码，连接到「${user.name}」的 dugong 个人助手：`))
    renderQrBlock(started.qrcodeUrl, started.qrcodeTerminal)

    const deadline = Date.now() + 8 * 60_000
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        const pollResp = await axios.get<WeixinLoginStatusResponse>(
            `${configuration.apiUrl}/cli/weixin/login/status`,
            {
                headers: apiHeaders(),
                params: { workspaceUser: user.id, sessionKey: started.sessionKey },
                timeout: 15_000
            }
        )
        const st = pollResp.data

        if (st.qrcodeUrl && st.qrcodeUrl !== lastQrUrl) {
            lastQrUrl = st.qrcodeUrl
            console.log(chalk.yellow(st.message))
            renderQrBlock(st.qrcodeUrl, st.qrcodeTerminal)
        } else if (st.status !== lastStatus) {
            lastStatus = st.status
            if (st.status === 'scaned') {
                console.log(chalk.cyan(`• ${st.message}`))
            }
        }

        if (st.status === 'need_verifycode') {
            if (!process.stdin.isTTY) {
                throw new Error('微信要求输入配对数字，当前非交互终端，请改用 dugong 网页端扫码完成验证。')
            }
            const rl = readline.createInterface({ input, output })
            let code = ''
            try {
                code = (await rl.question(chalk.yellow(`${st.message}: `))).trim()
            } finally {
                rl.close()
            }
            if (!code) continue
            await axios.post(
                `${configuration.apiUrl}/cli/weixin/login/verify`,
                { workspaceUserId: user.id, sessionKey: started.sessionKey, verifyCode: code },
                { headers: apiHeaders(), timeout: 15_000 }
            )
            lastStatus = 'wait'
            continue
        }

        if (st.status === 'confirmed' || st.status === 'already_connected') {
            console.log(chalk.green(`\n✓ ${st.message}`))
            if (st.binding) {
                console.log(chalk.gray(`  微信账号：${st.binding.userIdMasked}`))
                console.log(chalk.gray(`  Hub 已热启动长轮询，无需重启服务。`))
                if (st.binding.windowState === 'unactivated') {
                    console.log(chalk.yellow('  下一步：请在微信给助手发任意一句话（如“你好”）以激活 24 小时主动汇报通道。'))
                }
            }
            return
        }

        if (st.status === 'expired' || st.status === 'failed') {
            throw new Error(st.message)
        }
    }

    throw new Error('等待扫码超时，请重新执行 dugong weixin login')
}

async function runStatus(userArg?: string): Promise<void> {
    const { namespace, user } = await pickWorkspaceUser(userArg)
    const resp = await axios.get<WeixinBindingResponse>(
        `${configuration.apiUrl}/cli/weixin/binding`,
        {
            headers: apiHeaders(),
            params: { workspaceUser: user.id },
            timeout: 15_000
        }
    )
    const binding = resp.data.binding
    console.log(chalk.bold(`\ndugong 微信通道状态 · ${user.name} (${namespace})\n`))
    if (!binding) {
        console.log(chalk.gray('  状态：未绑定'))
        console.log(chalk.gray('  运行 `dugong weixin login` 或在网页助手面板扫码连接。'))
        return
    }
    const statusText = binding.status === 'active' ? chalk.green('active (Hub 常驻长轮询)') : chalk.red(binding.status)
    const windowText = binding.windowState === 'active'
        ? chalk.green('活跃 (24h 内有互动)')
        : binding.windowState === 'unactivated'
            ? chalk.yellow('未激活（需先在微信发任意消息）')
            : chalk.yellow('已休眠（超过 24h 未互动，发消息即可唤醒）')

    console.log(`  通道状态:   ${statusText}`)
    console.log(`  微信账号:   ${binding.userIdMasked}`)
    console.log(`  推送窗口:   ${windowText}`)
    console.log(`  异常汇报:   ${binding.config.alertsEnabled ? '开启' : '关闭'} (${binding.config.alertTypes.join(', ')})`)
    console.log(`  免打扰时段: ${binding.config.quietHoursEnabled ? `${binding.config.quietHoursStart}–${binding.config.quietHoursEnd} (${binding.config.timeZone})` : '关闭'}`)
    console.log(`  今日主动:   ${binding.proactiveTodayCount} / ${binding.config.maxProactivePerDay} 条`)
    if (binding.pendingOfflineAlertsCount > 0) {
        console.log(chalk.yellow(`  待补发异常: ${binding.pendingOfflineAlertsCount} 条（微信发消息后自动补发）`))
    }
    if (binding.lastError) {
        console.log(chalk.red(`  最近错误:   ${binding.lastError}`))
    }
}

async function runTest(userArg?: string): Promise<void> {
    const { user } = await pickWorkspaceUser(userArg)
    const resp = await axios.post<WeixinTestMessageResponse>(
        `${configuration.apiUrl}/cli/weixin/test`,
        { workspaceUserId: user.id },
        { headers: apiHeaders(), timeout: 20_000, validateStatus: () => true }
    )
    if (!resp.data.ok) {
        throw new Error(resp.data.error ?? `测试失败 (HTTP ${resp.status})`)
    }
    console.log(chalk.green(`✓ 已向「${user.name}」的微信发送测试消息${resp.data.messageId ? ` (id: ${resp.data.messageId})` : ''}`))
}

async function runLogout(userArg?: string): Promise<void> {
    const { user } = await pickWorkspaceUser(userArg)
    await axios.delete(
        `${configuration.apiUrl}/cli/weixin/binding`,
        {
            headers: apiHeaders(),
            params: { workspaceUser: user.id },
            timeout: 15_000
        }
    )
    console.log(chalk.green(`✓ 已解绑「${user.name}」的微信通道并停止 Hub 长轮询。`))
}

export async function handleWeixinCommand(args: string[]): Promise<void> {
    const parsed = parseWeixinArgs(args)
    if (parsed.subcommand === 'help') {
        showHelp()
        return
    }
    await initializeToken()
    switch (parsed.subcommand) {
        case 'login':
            await runLogin(parsed.user, parsed.force)
            return
        case 'status':
            await runStatus(parsed.user)
            return
        case 'test':
            await runTest(parsed.user)
            return
        case 'logout':
            await runLogout(parsed.user)
            return
    }
}

export const weixinCommand: CommandDefinition = {
    name: 'weixin',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await handleWeixinCommand(commandArgs)
        } catch (error) {
            console.error(chalk.red('dugong weixin:'), extractErrorMessage(error))
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
