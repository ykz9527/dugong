import { useEffect, useState, type FormEvent } from 'react'
import {
    ASSISTANT_CHANNEL_ALERT_TYPES,
    type AssistantChannelAlertType,
    type AssistantChannelBindingSummary,
    type AssistantChannelPlatform,
    type BindAssistantChannelRequest,
    type FeishuDomain,
    type QqChannelMode,
    type UpdateAssistantChannelConfigRequest
} from '@hapi/protocol'
import { readableError, type ApiClient } from '@/api/client'
import {
    SettingsRow,
    SettingsSection,
    SettingsSwitch,
    settingsPillClass,
    settingsRowClass
} from '@/components/settings/SettingsPrimitives'
import { Button } from '@/components/ui/button'
import { useAssistantChannelMutations } from '@/hooks/queries/useAssistantChannels'
import { useTranslation } from '@/lib/use-translation'
import { formatWeixinGuardSummary } from './WeixinChannelSection'

const fieldInputClass =
    'w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-1.5 text-[15px] text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none disabled:opacity-50'

type PlatformCopy = {
    appIdLabel: string
    appIdPlaceholder: string
    appSecretLabel: string
    appSecretPlaceholder: string
    targetLabel: string
    targetPlaceholder: string
}

const APP_PLATFORM_COPY: Record<AssistantChannelPlatform, PlatformCopy> = {
    feishu: {
        appIdLabel: 'channels.feishu.appId',
        appIdPlaceholder: 'channels.feishu.appIdPlaceholder',
        appSecretLabel: 'channels.feishu.appSecret',
        appSecretPlaceholder: 'channels.feishu.appSecretPlaceholder',
        targetLabel: 'channels.feishu.targetUser',
        targetPlaceholder: 'channels.feishu.targetUserPlaceholder'
    },
    qq: {
        appIdLabel: 'channels.qq.appId',
        appIdPlaceholder: 'channels.qq.appIdPlaceholder',
        appSecretLabel: 'channels.qq.appSecret',
        appSecretPlaceholder: 'channels.qq.appSecretPlaceholder',
        targetLabel: 'channels.qq.targetOpenId',
        targetPlaceholder: 'channels.qq.targetOpenIdPlaceholder'
    },
    dingtalk: {
        appIdLabel: 'channels.dingtalk.appId',
        appIdPlaceholder: 'channels.dingtalk.appIdPlaceholder',
        appSecretLabel: 'channels.dingtalk.appSecret',
        appSecretPlaceholder: 'channels.dingtalk.appSecretPlaceholder',
        targetLabel: 'channels.dingtalk.targetUser',
        targetPlaceholder: 'channels.dingtalk.targetUserPlaceholder'
    }
}

function buildBindPayload(params: {
    workspaceUserId: string
    platform: AssistantChannelPlatform
    feishuDomain: FeishuDomain
    qqMode: QqChannelMode
    qqSandbox: boolean
    appId: string
    appSecret: string
    wsUrl: string
    accessToken: string
    targetUserId: string
    t: (key: string) => string
}): { ok: true; payload: BindAssistantChannelRequest } | { ok: false; error: string } {
    const target = params.targetUserId.trim()
    const targetPart = target ? { targetUserId: target } : {}

    if (params.platform === 'qq' && params.qqMode === 'onebot') {
        if (!params.wsUrl.trim()) return { ok: false, error: params.t('channels.qq.wsUrl') }
        const tok = params.accessToken.trim()
        return {
            ok: true,
            payload: {
                workspaceUserId: params.workspaceUserId,
                platform: 'qq',
                mode: 'onebot',
                wsUrl: params.wsUrl.trim(),
                ...(tok ? { accessToken: tok } : {}),
                ...targetPart
            }
        }
    }

    const copy = APP_PLATFORM_COPY[params.platform]
    if (!params.appId.trim() || !params.appSecret.trim()) {
        return { ok: false, error: `${params.t(copy.appIdLabel)} / ${params.t(copy.appSecretLabel)}` }
    }

    if (params.platform === 'feishu') {
        return {
            ok: true,
            payload: {
                workspaceUserId: params.workspaceUserId,
                platform: 'feishu',
                appId: params.appId.trim(),
                appSecret: params.appSecret.trim(),
                domain: params.feishuDomain,
                ...targetPart
            }
        }
    }
    if (params.platform === 'qq') {
        return {
            ok: true,
            payload: {
                workspaceUserId: params.workspaceUserId,
                platform: 'qq',
                mode: 'official',
                appId: params.appId.trim(),
                appSecret: params.appSecret.trim(),
                sandbox: params.qqSandbox,
                ...targetPart
            }
        }
    }
    return {
        ok: true,
        payload: {
            workspaceUserId: params.workspaceUserId,
            platform: 'dingtalk',
            appId: params.appId.trim(),
            appSecret: params.appSecret.trim(),
            ...targetPart
        }
    }
}

function ChannelCredentialForm(props: {
    workspaceUserId: string
    platform: AssistantChannelPlatform
    feishuDomain: FeishuDomain
    onFeishuDomainChange: (domain: FeishuDomain) => void
    qqMode: QqChannelMode
    onQqModeChange: (mode: QqChannelMode) => void
    qqSandbox: boolean
    onQqSandboxChange: (sandbox: boolean) => void
    isPending: boolean
    showCancel: boolean
    onSubmit: (payload: BindAssistantChannelRequest) => Promise<void>
    onValidationError: (message: string) => void
    onCancel: () => void
}) {
    const { t } = useTranslation()
    const [appId, setAppId] = useState('')
    const [appSecret, setAppSecret] = useState('')
    const [wsUrl, setWsUrl] = useState('')
    const [accessToken, setAccessToken] = useState('')
    const [targetUserId, setTargetUserId] = useState('')

    useEffect(() => {
        setAppId('')
        setAppSecret('')
        setWsUrl('')
        setAccessToken('')
        setTargetUserId('')
    }, [props.workspaceUserId, props.platform])

    const handleSubmit = async (event: FormEvent) => {
        event.preventDefault()
        const built = buildBindPayload({
            workspaceUserId: props.workspaceUserId,
            platform: props.platform,
            feishuDomain: props.feishuDomain,
            qqMode: props.qqMode,
            qqSandbox: props.qqSandbox,
            appId,
            appSecret,
            wsUrl,
            accessToken,
            targetUserId,
            t
        })
        if (!built.ok) {
            props.onValidationError(built.error)
            return
        }
        await props.onSubmit(built.payload)
        setAppSecret('')
        setAccessToken('')
    }

    const copy = APP_PLATFORM_COPY[props.platform]
    const isOneBot = props.platform === 'qq' && props.qqMode === 'onebot'

    return (
        <form onSubmit={(e) => void handleSubmit(e)} className="pw-ledger space-y-4 border-b border-[var(--app-border)] py-4">
            {props.platform === 'feishu' ? (
                <div className="space-y-1.5">
                    <div className="text-xs font-semibold text-[var(--app-hint)]">{t('channels.feishu.domain')}</div>
                    <div className="flex flex-wrap gap-2">
                        {(['feishu', 'lark'] as const).map((domain) => (
                            <button
                                key={domain}
                                type="button"
                                onClick={() => props.onFeishuDomainChange(domain)}
                                className={settingsPillClass(props.feishuDomain === domain)}
                            >
                                {t(`channels.feishu.domain.${domain}`)}
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}

            {props.platform === 'qq' ? (
                <div className="space-y-1.5">
                    <div className="text-xs font-semibold text-[var(--app-hint)]">{t('channels.qq.mode')}</div>
                    <div className="flex flex-wrap gap-2">
                        {(['official', 'onebot'] as const).map((mode) => (
                            <button
                                key={mode}
                                type="button"
                                onClick={() => props.onQqModeChange(mode)}
                                className={settingsPillClass(props.qqMode === mode)}
                            >
                                {t(`channels.qq.mode.${mode}`)}
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}

            {isOneBot ? (
                <>
                    <label className="block space-y-1">
                        <span className="text-xs font-semibold text-[var(--app-hint)]">{t('channels.qq.wsUrl')}</span>
                        <input
                            type="text"
                            value={wsUrl}
                            onChange={(e) => setWsUrl(e.target.value)}
                            placeholder={t('channels.qq.wsUrlPlaceholder')}
                            autoComplete="off"
                            className={fieldInputClass}
                        />
                    </label>
                    <label className="block space-y-1">
                        <span className="text-xs font-semibold text-[var(--app-hint)]">{t('channels.qq.accessToken')}</span>
                        <input
                            type="password"
                            value={accessToken}
                            onChange={(e) => setAccessToken(e.target.value)}
                            placeholder={t('channels.qq.accessTokenPlaceholder')}
                            autoComplete="new-password"
                            className={fieldInputClass}
                        />
                    </label>
                    <label className="block space-y-1">
                        <span className="text-xs font-semibold text-[var(--app-hint)]">{t('channels.qq.targetQq')}</span>
                        <input
                            type="text"
                            value={targetUserId}
                            onChange={(e) => setTargetUserId(e.target.value)}
                            placeholder={t('channels.qq.targetQqPlaceholder')}
                            autoComplete="off"
                            className={fieldInputClass}
                        />
                    </label>
                </>
            ) : (
                <>
                    <label className="block space-y-1">
                        <span className="text-xs font-semibold text-[var(--app-hint)]">{t(copy.appIdLabel)}</span>
                        <input
                            type="text"
                            value={appId}
                            onChange={(e) => setAppId(e.target.value)}
                            placeholder={t(copy.appIdPlaceholder)}
                            autoComplete="off"
                            className={fieldInputClass}
                        />
                    </label>
                    <label className="block space-y-1">
                        <span className="text-xs font-semibold text-[var(--app-hint)]">{t(copy.appSecretLabel)}</span>
                        <input
                            type="password"
                            value={appSecret}
                            onChange={(e) => setAppSecret(e.target.value)}
                            placeholder={t(copy.appSecretPlaceholder)}
                            autoComplete="new-password"
                            className={fieldInputClass}
                        />
                    </label>
                    {props.platform === 'qq' ? (
                        <SettingsSwitch
                            label={t('channels.qq.sandbox')}
                            description={t('channels.qq.sandboxDesc')}
                            checked={props.qqSandbox}
                            onChange={props.onQqSandboxChange}
                        />
                    ) : null}
                    <label className="block space-y-1">
                        <span className="text-xs font-semibold text-[var(--app-hint)]">{t(copy.targetLabel)}</span>
                        <input
                            type="text"
                            value={targetUserId}
                            onChange={(e) => setTargetUserId(e.target.value)}
                            placeholder={t(copy.targetPlaceholder)}
                            autoComplete="off"
                            className={fieldInputClass}
                        />
                    </label>
                </>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button type="submit" size="sm" disabled={props.isPending}>
                    {props.isPending ? t('channels.action.binding') : t('channels.action.bind')}
                </Button>
                {props.showCancel ? (
                    <Button type="button" size="sm" variant="outline" onClick={props.onCancel}>
                        {t('weixin.action.cancel')}
                    </Button>
                ) : null}
            </div>
        </form>
    )
}

function ChannelAlertConfigSection(props: {
    platform: AssistantChannelPlatform
    binding: AssistantChannelBindingSummary
    isPending: boolean
    compact?: boolean
    onUpdateConfig: (patch: Omit<UpdateAssistantChannelConfigRequest, 'workspaceUserId' | 'platform'>) => void
    onOpenFullSettings?: () => void
}) {
    const { t } = useTranslation()
    const { binding } = props

    const toggleAlertType = (type: AssistantChannelAlertType) => {
        if (props.isPending) return
        const has = binding.config.alertTypes.includes(type)
        const next = has
            ? binding.config.alertTypes.filter((item) => item !== type)
            : [...binding.config.alertTypes, type]
        props.onUpdateConfig({ alertTypes: next })
    }

    return (
        <>
            <SettingsSection
                title={t('weixin.alerts.section')}
                description={t('weixin.alerts.sectionDesc')}
            >
                <SettingsSwitch
                    label={t('weixin.alerts.enabled')}
                    description={t('weixin.alerts.enabledDesc')}
                    checked={binding.config.alertsEnabled}
                    onChange={(checked) => {
                        if (!props.isPending) props.onUpdateConfig({ alertsEnabled: checked })
                    }}
                />

                {binding.config.alertsEnabled ? (
                    <div className="pw-ledger py-3.5">
                        <div className="text-xs font-semibold text-[var(--app-hint)]">{t('weixin.alerts.types')}</div>
                        <div className="mt-2.5 flex flex-wrap gap-2">
                            {ASSISTANT_CHANNEL_ALERT_TYPES.map((type) => (
                                <button
                                    key={type}
                                    type="button"
                                    disabled={props.isPending}
                                    onClick={() => toggleAlertType(type)}
                                    className={settingsPillClass(binding.config.alertTypes.includes(type))}
                                >
                                    {t(`weixin.alerts.type.${type}`)}
                                </button>
                            ))}
                        </div>
                    </div>
                ) : null}

                <details className={`group ${settingsRowClass}`} data-testid={`channel-${props.platform}-advanced-guard`}>
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-4 [&::-webkit-details-marker]:hidden">
                        <span className="min-w-0">
                            <span className="block text-[15px] text-[var(--app-fg)]">{t('weixin.guard.advancedTitle')}</span>
                            <span className="mt-0.5 block text-[13px] leading-snug text-[var(--app-hint)]">
                                {formatWeixinGuardSummary(binding.config, t)}
                            </span>
                        </span>
                        <span className="pw-plus shrink-0 text-[var(--app-fg)]" aria-hidden="true" />
                    </summary>

                    <div className="pt-3">
                        <SettingsSwitch
                            label={t('weixin.guard.quietHours')}
                            description={t('weixin.guard.quietHoursDesc')}
                            checked={binding.config.quietHoursEnabled}
                            onChange={(checked) => {
                                if (!props.isPending) props.onUpdateConfig({ quietHoursEnabled: checked })
                            }}
                        />

                        {binding.config.quietHoursEnabled ? (
                            <div className={`flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${settingsRowClass}`}>
                                <div className="min-w-0">
                                    <div className="text-[15px] text-[var(--app-fg)]">
                                        {`${binding.config.quietHoursStart} ${t('weixin.guard.to')} ${binding.config.quietHoursEnd}`}
                                    </div>
                                    <div className="mt-0.5 text-[13px] leading-snug text-[var(--app-hint)]">
                                        {binding.config.timeZone}
                                    </div>
                                </div>
                                <div className="flex shrink-0 flex-wrap items-center gap-2">
                                    <input
                                        type="time"
                                        aria-label={`${t('weixin.guard.quietHours')} start`}
                                        value={binding.config.quietHoursStart}
                                        disabled={props.isPending}
                                        onChange={(e) => {
                                            if (e.target.value) props.onUpdateConfig({ quietHoursStart: e.target.value })
                                        }}
                                        className="border-0 border-b border-[var(--app-rule)] bg-transparent py-0.5 font-mono text-xs text-[var(--app-fg)] focus:border-[var(--app-accent)] focus:outline-none"
                                    />
                                    <span className="text-xs text-[var(--app-hint)]">{t('weixin.guard.to')}</span>
                                    <input
                                        type="time"
                                        aria-label={`${t('weixin.guard.quietHours')} end`}
                                        value={binding.config.quietHoursEnd}
                                        disabled={props.isPending}
                                        onChange={(e) => {
                                            if (e.target.value) props.onUpdateConfig({ quietHoursEnd: e.target.value })
                                        }}
                                        className="border-0 border-b border-[var(--app-rule)] bg-transparent py-0.5 font-mono text-xs text-[var(--app-fg)] focus:border-[var(--app-accent)] focus:outline-none"
                                    />
                                </div>
                            </div>
                        ) : null}

                        <SettingsSwitch
                            label={t('weixin.alerts.suppressWeb')}
                            description={t('weixin.alerts.suppressWebDesc')}
                            checked={binding.config.suppressWhenWebActive}
                            onChange={(checked) => {
                                if (!props.isPending) props.onUpdateConfig({ suppressWhenWebActive: checked })
                            }}
                        />

                        <div className={`flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${settingsRowClass}`}>
                            <div className="min-w-0">
                                <div className="text-[15px] text-[var(--app-fg)]">{t('weixin.guard.cooldown')}</div>
                                <div className="mt-0.5 text-[13px] leading-snug text-[var(--app-hint)]">{t('weixin.guard.cooldownDesc')}</div>
                            </div>
                            <div className="flex shrink-0 flex-wrap gap-1.5">
                                {[5, 15, 30, 60].map((mins) => (
                                    <button
                                        key={mins}
                                        type="button"
                                        disabled={props.isPending}
                                        onClick={() => props.onUpdateConfig({ cooldownMinutes: mins })}
                                        className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors duration-300 ${
                                            binding.config.cooldownMinutes === mins
                                                ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                : 'border-[var(--app-border)] text-[var(--app-fg)] hover:border-[var(--app-fg)]'
                                        }`}
                                    >
                                        {mins}m
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className={`flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${settingsRowClass}`}>
                            <div className="min-w-0">
                                <div className="text-[15px] text-[var(--app-fg)]">{t('weixin.guard.dailyCap')}</div>
                                <div className="mt-0.5 text-[13px] leading-snug text-[var(--app-hint)]">{t('weixin.guard.dailyCapDesc')}</div>
                            </div>
                            <div className="flex shrink-0 flex-wrap gap-1.5">
                                {[4, 8, 15, 25].map((cap) => (
                                    <button
                                        key={cap}
                                        type="button"
                                        disabled={props.isPending}
                                        onClick={() => props.onUpdateConfig({ maxProactivePerDay: cap })}
                                        className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors duration-300 ${
                                            binding.config.maxProactivePerDay === cap
                                                ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                : 'border-[var(--app-border)] text-[var(--app-fg)] hover:border-[var(--app-fg)]'
                                        }`}
                                    >
                                        {cap}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <SettingsRow
                            label={t('channels.commands.section')}
                            description={t('channels.commands.desc')}
                        />
                    </div>
                </details>
            </SettingsSection>

            {props.compact && props.onOpenFullSettings ? (
                <div className="flex justify-end">
                    <button
                        type="button"
                        onClick={props.onOpenFullSettings}
                        className="pw-underline text-xs font-semibold text-[var(--app-fg)]"
                    >
                        {t('weixin.action.fullSettings')} →
                    </button>
                </div>
            ) : null}
        </>
    )
}

function ChannelBindingStatusRows(props: {
    binding: AssistantChannelBindingSummary
    editingCredentials: boolean
    isSendingTest: boolean
    isUnbinding: boolean
    isUpdatingConfig: boolean
    onSendTest: () => void
    onEditCredentials: () => void
    onUnbind: () => void
    onUnmute: () => void
}) {
    const { t } = useTranslation()
    const { binding } = props
    const isHealthy = binding.status === 'active' && binding.windowState === 'active'
    const mutedUntil = binding.config.mutedUntil && binding.config.mutedUntil > Date.now()
        ? binding.config.mutedUntil
        : null
    const statusIdentity = [
        t(`channels.status.${binding.status}`),
        binding.botName || binding.botIdMasked,
        binding.userIdMasked || null
    ].filter(Boolean).join(' · ')
    const statusDetail = binding.status === 'expired'
        ? (binding.lastError || t('channels.expired.desc'))
        : binding.windowState === 'active'
            ? t('channels.window.active')
            : t('channels.window.unactivated')

    return (
        <>
            <div className={`flex min-h-12 flex-wrap items-center justify-between gap-4 ${settingsRowClass}`}>
                <div className="min-w-0">
                    <div className="inline-flex items-center gap-2 text-[15px] text-[var(--app-fg)]">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${isHealthy ? 'bg-[var(--app-fg)]' : 'bg-[var(--app-accent)]'}`} />
                        <span className="truncate">{statusIdentity}</span>
                    </div>
                    <div className={`mt-0.5 text-[13px] leading-snug ${!isHealthy ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                        {statusDetail}
                    </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                    {binding.status === 'active' ? (
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={props.isSendingTest}
                            onClick={props.onSendTest}
                        >
                            {props.isSendingTest ? t('channels.action.sendingTest') : t('channels.action.sendTest')}
                        </Button>
                    ) : null}
                    {!props.editingCredentials && binding.status !== 'expired' ? (
                        <Button type="button" size="sm" variant="outline" onClick={props.onEditCredentials}>
                            {t('channels.action.rebind')}
                        </Button>
                    ) : null}
                    <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={props.isUnbinding}
                        onClick={props.onUnbind}
                    >
                        {props.isUnbinding ? t('channels.action.unbinding') : t('channels.action.unbind')}
                    </Button>
                </div>
            </div>

            {binding.status === 'active' && binding.windowState === 'unactivated' ? (
                <SettingsRow label={t('channels.wake.title')} description={t('channels.wake.desc')} />
            ) : null}

            <SettingsRow
                label={t('weixin.account.todayCount', {
                    count: binding.proactiveTodayCount,
                    max: binding.config.maxProactivePerDay
                })}
                description={binding.pendingOfflineAlertsCount > 0
                    ? t('weixin.account.pendingOffline', { count: binding.pendingOfflineAlertsCount })
                    : undefined}
            />

            {mutedUntil ? (
                <SettingsRow
                    label={t('weixin.guard.muted', {
                        time: new Date(mutedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                    })}
                    trailing={(
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={props.isUpdatingConfig}
                            onClick={props.onUnmute}
                        >
                            {t('weixin.guard.unmute')}
                        </Button>
                    )}
                />
            ) : null}
        </>
    )
}

export function AssistantChannelPlatformSection(props: {
    api: ApiClient
    workspaceUserId: string
    workspaceUserName: string
    platform: AssistantChannelPlatform
    binding: AssistantChannelBindingSummary | null
    isLoading: boolean
    loadError: string | null
    compact?: boolean
    onOpenFullSettings?: () => void
}) {
    const { t } = useTranslation()
    const { bind, updateConfig, sendTest, unbind } = useAssistantChannelMutations(props.api, props.workspaceUserId)
    const { platform, binding } = props

    const [editingCredentials, setEditingCredentials] = useState(false)
    const [feishuDomain, setFeishuDomain] = useState<FeishuDomain>(binding?.meta.domain ?? 'feishu')
    const [qqMode, setQqMode] = useState<QqChannelMode>(binding?.meta.mode ?? 'official')
    const [qqSandbox, setQqSandbox] = useState<boolean>(Boolean(binding?.meta.sandbox))
    const [testFeedback, setTestFeedback] = useState<{ ok: boolean; text: string } | null>(null)
    const [formError, setFormError] = useState<string | null>(null)

    useEffect(() => {
        setEditingCredentials(false)
        setFeishuDomain(binding?.meta.domain ?? 'feishu')
        setQqMode(binding?.meta.mode ?? 'official')
        setQqSandbox(Boolean(binding?.meta.sandbox))
        setTestFeedback(null)
        setFormError(null)
    }, [props.workspaceUserId, platform])

    const showForm = !binding || editingCredentials || binding.status === 'expired'
    const mutationError = updateConfig.error ?? unbind.error
    const platformDesc = platform === 'feishu'
        ? t('channels.feishu.desc')
        : platform === 'dingtalk'
            ? t('channels.dingtalk.desc')
            : qqMode === 'onebot'
                ? t('channels.qq.onebotDesc')
                : t('channels.qq.officialDesc')

    const handleBind = async (payload: BindAssistantChannelRequest) => {
        setFormError(null)
        setTestFeedback(null)
        try {
            await bind.mutateAsync(payload)
            setEditingCredentials(false)
        } catch (error) {
            setFormError(readableError(error))
        }
    }

    const handleSendTest = async () => {
        setTestFeedback(null)
        try {
            const res = await sendTest.mutateAsync(platform)
            setTestFeedback({ ok: res.ok, text: res.ok ? t('channels.test.success') : (res.error ?? 'Failed') })
        } catch (error) {
            setTestFeedback({ ok: false, text: readableError(error) })
        }
    }

    const handleUnbind = async () => {
        setTestFeedback(null)
        setFormError(null)
        setEditingCredentials(false)
        try {
            await unbind.mutateAsync(platform)
        } catch {
            // Surfaced via mutationError below.
        }
    }

    return (
        <div className={props.compact ? 'flex flex-col gap-6' : 'flex flex-col gap-10'}>
            <SettingsSection
                title={t('weixin.scope.label', { name: props.workspaceUserName })}
                description={showForm ? platformDesc : undefined}
            >
                {props.isLoading ? (
                    <p className="py-4 text-[13px] text-[var(--app-hint)]">{t('common.loading')}</p>
                ) : props.loadError ? (
                    <p role="alert" className="py-3 text-[13px] text-[var(--app-accent)]">{props.loadError}</p>
                ) : (
                    <>
                        {binding ? (
                            <ChannelBindingStatusRows
                                binding={binding}
                                editingCredentials={editingCredentials}
                                isSendingTest={sendTest.isPending}
                                isUnbinding={unbind.isPending}
                                isUpdatingConfig={updateConfig.isPending}
                                onSendTest={() => void handleSendTest()}
                                onEditCredentials={() => {
                                    setEditingCredentials(true)
                                    setFormError(null)
                                }}
                                onUnbind={() => void handleUnbind()}
                                onUnmute={() => updateConfig.mutate({ platform, mutedUntil: null })}
                            />
                        ) : null}

                        {showForm ? (
                            <ChannelCredentialForm
                                workspaceUserId={props.workspaceUserId}
                                platform={platform}
                                feishuDomain={feishuDomain}
                                onFeishuDomainChange={setFeishuDomain}
                                qqMode={qqMode}
                                onQqModeChange={(mode) => {
                                    setQqMode(mode)
                                    setFormError(null)
                                }}
                                qqSandbox={qqSandbox}
                                onQqSandboxChange={setQqSandbox}
                                isPending={bind.isPending}
                                showCancel={Boolean(binding && editingCredentials)}
                                onSubmit={handleBind}
                                onValidationError={setFormError}
                                onCancel={() => {
                                    setEditingCredentials(false)
                                    setFormError(null)
                                }}
                            />
                        ) : null}
                    </>
                )}

                {formError ? <p role="alert" className="pt-2 text-[13px] text-[var(--app-accent)]">{formError}</p> : null}
                {testFeedback ? (
                    <p role="status" className={`pt-2 text-[13px] ${testFeedback.ok ? 'text-[var(--app-fg)]' : 'text-[var(--app-accent)]'}`}>
                        {testFeedback.text}
                    </p>
                ) : null}
                {mutationError ? (
                    <p role="alert" className="pt-2 text-[13px] text-[var(--app-accent)]">
                        {readableError(mutationError)}
                    </p>
                ) : null}
            </SettingsSection>

            {binding ? (
                <ChannelAlertConfigSection
                    platform={platform}
                    binding={binding}
                    isPending={updateConfig.isPending}
                    compact={props.compact}
                    onUpdateConfig={(patch) => updateConfig.mutate({ platform, ...patch })}
                    onOpenFullSettings={props.onOpenFullSettings}
                />
            ) : null}
        </div>
    )
}
