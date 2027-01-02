import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
    AssistantChannelBindingSummary,
    BindAssistantChannelRequest,
    UpdateAssistantChannelConfigRequest,
    UpdateWeixinConfigRequest,
    WeixinBindingSummary,
    WeixinLoginStatusResponse
} from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { AssistantChannelsHub } from './AssistantChannelsHub'
import { WeixinChannelSection } from './WeixinChannelSection'

const qrToDataUrlMock = vi.hoisted(() => vi.fn(async (url: string) => `data:image/png;base64,qr:${url}`))

vi.mock('qrcode', () => ({
    toDataURL: qrToDataUrlMock,
    default: { toDataURL: qrToDataUrlMock },
}))

afterEach(() => {
    cleanup()
    localStorage.clear()
    qrToDataUrlMock.mockClear()
    vi.restoreAllMocks()
})

function makeBinding(overrides: Partial<WeixinBindingSummary> = {}): WeixinBindingSummary {
    return {
        id: 'wx-bind-1',
        namespace: 'default',
        workspaceUserId: 'u-1',
        status: 'active',
        botIdMasked: 'bot_***01',
        userIdMasked: 'wx_***88',
        windowState: 'active',
        lastInboundAt: 1_700_000_000_000,
        lastOutboundAt: 1_700_000_000_000,
        contextTokenAt: 1_700_000_000_000,
        proactiveTodayCount: 2,
        pendingOfflineAlertsCount: 0,
        lastError: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        config: {
            alertsEnabled: true,
            alertTypes: ['blocked', 'permission', 'quota'],
            suppressWhenWebActive: true,
            quietHoursEnabled: true,
            quietHoursStart: '23:00',
            quietHoursEnd: '08:00',
            timeZone: 'Asia/Shanghai',
            cooldownMinutes: 15,
            maxProactivePerDay: 8,
            mutedUntil: null,
        },
        ...overrides,
    }
}

function makeApi(
    binding: WeixinBindingSummary | null = makeBinding(),
    overrides: Partial<{
        startWeixinLogin: (workspaceUserId: string, force?: boolean) => Promise<WeixinLoginStatusResponse>
        getWeixinLoginStatus: (workspaceUserId: string, sessionKey: string) => Promise<WeixinLoginStatusResponse>
        submitWeixinVerifyCode: (workspaceUserId: string, sessionKey: string, code: string) => Promise<WeixinLoginStatusResponse>
    }> = {}
) {
    return {
        getWeixinBinding: vi.fn(async () => ({ binding })),
        updateWeixinConfig: vi.fn(async (req: UpdateWeixinConfigRequest) => {
            const { workspaceUserId: _uid, ...patch } = req
            return {
                binding: binding ? { ...binding, config: { ...binding.config, ...patch } } : null
            }
        }),
        sendWeixinTestMessage: vi.fn(async () => ({ ok: true })),
        unbindWeixin: vi.fn(async () => ({ ok: true })),
        startWeixinLogin: vi.fn(overrides.startWeixinLogin ?? (async () => ({
            sessionKey: 'qr-session-1',
            status: 'wait' as const,
            message: 'Scan QR',
            qrcodeUrl: 'https://weixin.example/qr/1',
        }))),
        getWeixinLoginStatus: vi.fn(overrides.getWeixinLoginStatus ?? (async () => ({
            sessionKey: 'qr-session-1',
            status: 'wait' as const,
            message: 'Scan QR',
            qrcodeUrl: 'https://weixin.example/qr/1',
        }))),
        submitWeixinVerifyCode: vi.fn(overrides.submitWeixinVerifyCode ?? (async () => ({
            sessionKey: 'qr-session-1',
            status: 'wait' as const,
            message: 'Verified',
        }))),
    } as unknown as ApiClient
}

function renderSection(api: ApiClient, options?: { compact?: boolean; onOpenFullSettings?: () => void }) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <WeixinChannelSection
                    api={api}
                    workspaceUserId="u-1"
                    workspaceUserName="Alice"
                    compact={options?.compact}
                    onOpenFullSettings={options?.onOpenFullSettings}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
}

describe('WeixinChannelSection', () => {
    it('folds advanced anti-spam guardrails by default with a dynamic 1-line summary in zh-CN', async () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        const api = makeApi()
        renderSection(api)

        const details = await screen.findByTestId('weixin-advanced-guard') as HTMLDetailsElement
        expect(details.open).toBe(false)
        expect(screen.getByText('高级防打扰设置')).toBeInTheDocument()
        expect(screen.getByText('安静 23:00–08:00 · 网页活跃静默 · 冷却 15 分钟 · 上限 8 条/天')).toBeInTheDocument()
        // Core status and controls stay on the primary surface.
        expect(screen.getByRole('button', { name: '发送测试消息' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '解绑微信' })).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: '启用异常主动汇报' })).toBeChecked()

        // Expanding reveals quiet hours, web-active suppression, cooldown, daily cap, shortcuts, and CLI command.
        fireEvent.click(screen.getByText('高级防打扰设置'))
        expect(screen.getByText('dugong weixin status')).toBeInTheDocument()
        expect(screen.getByText('微信快捷指令')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: '30m' }))
        await waitFor(() => expect(api.updateWeixinConfig).toHaveBeenCalledWith({
            workspaceUserId: 'u-1',
            cooldownMinutes: 30,
        }))

        fireEvent.click(screen.getByRole('button', { name: '15' }))
        await waitFor(() => expect(api.updateWeixinConfig).toHaveBeenCalledWith({
            workspaceUserId: 'u-1',
            maxProactivePerDay: 15,
        }))
    })

    it('renders cleanly in compact mode with collapsed guardrails and full-settings shortcut', async () => {
        const onOpenFullSettings = vi.fn()
        const binding = makeBinding({
            config: {
                ...makeBinding().config,
                quietHoursEnabled: false,
                suppressWhenWebActive: false,
                cooldownMinutes: 30,
                maxProactivePerDay: 15,
            }
        })
        const api = makeApi(binding)
        renderSection(api, { compact: true, onOpenFullSettings })

        const details = await screen.findByTestId('weixin-advanced-guard') as HTMLDetailsElement
        expect(details.open).toBe(false)
        expect(screen.getByText('Quiet hours off · Cooldown 30m · Cap 15/day')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: /Full settings/ }))
        expect(onOpenFullSettings).toHaveBeenCalledTimes(1)
    })

    it('loads qrcode dynamically only when starting QR login', async () => {
        const api = makeApi(null)
        renderSection(api)

        const startBtn = await screen.findByRole('button', { name: /Start QR|扫码绑定|Generate QR/i })
        expect(qrToDataUrlMock).not.toHaveBeenCalled()

        fireEvent.click(startBtn)

        const qrImage = await screen.findByRole('img')
        expect(qrToDataUrlMock).toHaveBeenCalledTimes(1)
        expect(qrImage).toHaveAttribute('src', 'data:image/png;base64,qr:https://weixin.example/qr/1')
    })

    it('ignores Enter in the verify code input during IME composition', async () => {
        const api = makeApi(null, {
            startWeixinLogin: async () => ({
                sessionKey: 'qr-verify-1',
                status: 'need_verifycode',
                message: 'Enter verification code',
            }),
        })
        renderSection(api)

        const startBtn = await screen.findByRole('button', { name: /Start QR|扫码绑定|Generate QR/i })
        fireEvent.click(startBtn)

        const input = await screen.findByRole('textbox')
        fireEvent.change(input, { target: { value: '123456' } })

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
        fireEvent.keyDown(input, { key: 'Enter', isComposing: false, keyCode: 229 })
        expect(api.submitWeixinVerifyCode).not.toHaveBeenCalled()

        fireEvent.keyDown(input, { key: 'Enter', isComposing: false, keyCode: 13 })
        await waitFor(() => expect(api.submitWeixinVerifyCode).toHaveBeenCalledWith('u-1', 'qr-verify-1', '123456'))
    })
})

describe('AssistantChannelsHub (Feishu, QQ, DingTalk)', () => {
    function makeChannelBinding(overrides: Partial<AssistantChannelBindingSummary> = {}): AssistantChannelBindingSummary {
        return {
            id: 'ch-feishu-1',
            namespace: 'default',
            workspaceUserId: 'u-1',
            platform: 'feishu',
            status: 'active',
            botIdMasked: '***demo',
            userIdMasked: '***9999',
            botName: 'FeishuHelper',
            windowState: 'active',
            meta: { domain: 'feishu' },
            lastInboundAt: 1_700_000_000_000,
            lastOutboundAt: 1_700_000_000_000,
            proactiveTodayCount: 1,
            pendingOfflineAlertsCount: 0,
            lastError: null,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            config: makeBinding().config,
            ...overrides,
        }
    }

    function renderHub(initialBindings: AssistantChannelBindingSummary[] = []) {
        let bindings = [...initialBindings]
        const bindAssistantChannel = vi.fn(async (payload: BindAssistantChannelRequest) => {
            const created = makeChannelBinding({
                id: `ch-${payload.platform}`,
                platform: payload.platform,
                botName: payload.platform === 'qq' ? 'QqHelper' : 'FeishuHelper',
                meta: payload.platform === 'qq'
                    ? (payload.mode === 'onebot'
                        ? { mode: 'onebot', wsUrlMasked: 'ws://127.0.0.1:3001' }
                        : { mode: 'official', sandbox: Boolean(payload.sandbox) })
                    : payload.platform === 'feishu'
                        ? { domain: payload.domain ?? 'feishu' }
                        : {},
                windowState: payload.targetUserId ? 'active' : 'unactivated',
                userIdMasked: payload.targetUserId ? '***1234' : '',
            })
            bindings = [...bindings.filter((b) => b.platform !== payload.platform), created]
            return { binding: created }
        })
        const sendAssistantChannelTestMessage = vi.fn(async () => ({ ok: true, messageId: 'm-1' }))
        const unbindAssistantChannel = vi.fn(async (_uid: string, platform: string) => {
            bindings = bindings.filter((b) => b.platform !== platform)
            return { ok: true }
        })
        const updateAssistantChannelConfig = vi.fn(async (req: UpdateAssistantChannelConfigRequest) => {
            const { workspaceUserId: _u, platform, ...patch } = req
            const existing = bindings.find((b) => b.platform === platform)
            const updated = existing ? { ...existing, config: { ...existing.config, ...patch } } : null
            if (updated) {
                bindings = bindings.map((b) => (b.platform === platform ? updated : b))
            }
            return { binding: updated }
        })

        const api = {
            ...makeApi(null),
            getAssistantChannelBindings: vi.fn(async () => ({ bindings })),
            bindAssistantChannel,
            updateAssistantChannelConfig,
            sendAssistantChannelTestMessage,
            unbindAssistantChannel,
        } as unknown as ApiClient

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <AssistantChannelsHub
                        api={api}
                        workspaceUserId="u-1"
                        workspaceUserName="Alice"
                    />
                </I18nProvider>
            </QueryClientProvider>
        )

        return {
            api,
            bindAssistantChannel,
            updateAssistantChannelConfig,
            sendAssistantChannelTestMessage,
            unbindAssistantChannel,
        }
    }

    it('switches to Feishu, submits credentials, sends a test message, and unbinds', async () => {
        const { bindAssistantChannel, sendAssistantChannelTestMessage, unbindAssistantChannel } = renderHub()

        fireEvent.click(screen.getByRole('tab', { name: 'Feishu' }))

        fireEvent.change(await screen.findByLabelText('App ID'), { target: { value: 'cli_demo_1' } })
        fireEvent.change(screen.getByLabelText('App Secret'), { target: { value: 'secret_demo_1' } })
        fireEvent.change(screen.getByLabelText('Open ID (optional)'), { target: { value: 'ou_demo_9999' } })
        fireEvent.click(screen.getByRole('button', { name: 'Verify & connect' }))

        await waitFor(() => expect(bindAssistantChannel).toHaveBeenCalledWith({
            workspaceUserId: 'u-1',
            platform: 'feishu',
            appId: 'cli_demo_1',
            appSecret: 'secret_demo_1',
            domain: 'feishu',
            targetUserId: 'ou_demo_9999',
        }))

        const testBtn = await screen.findByRole('button', { name: 'Send test message' })
        fireEvent.click(testBtn)
        await waitFor(() => expect(sendAssistantChannelTestMessage).toHaveBeenCalledWith('u-1', 'feishu'))
        expect(await screen.findByText('Test message delivered.')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Unbind' }))
        await waitFor(() => expect(unbindAssistantChannel).toHaveBeenCalledWith('u-1', 'feishu'))
    })

    it('supports switching QQ between Official Bot and OneBot v11 modes and binding OneBot', async () => {
        const { bindAssistantChannel } = renderHub()

        fireEvent.click(screen.getByRole('tab', { name: 'QQ' }))
        expect(await screen.findByLabelText('App ID')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'OneBot v11' }))
        fireEvent.change(await screen.findByLabelText('WebSocket URL'), { target: { value: 'ws://127.0.0.1:3001' } })
        fireEvent.change(screen.getByLabelText('Access Token (optional)'), { target: { value: 'my-tok' } })
        fireEvent.change(screen.getByLabelText('QQ Number (optional)'), { target: { value: '12345678' } })
        fireEvent.click(screen.getByRole('button', { name: 'Verify & connect' }))

        await waitFor(() => expect(bindAssistantChannel).toHaveBeenCalledWith({
            workspaceUserId: 'u-1',
            platform: 'qq',
            mode: 'onebot',
            wsUrl: 'ws://127.0.0.1:3001',
            accessToken: 'my-tok',
            targetUserId: '12345678',
        }))
    })
})
