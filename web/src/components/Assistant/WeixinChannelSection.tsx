import { useEffect, useRef, useState } from 'react'
import {
    WEIXIN_ALERT_TYPES,
    type WeixinAlertType,
    type WeixinLoginStatusResponse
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
import { useWeixinBinding, useWeixinMutations } from '@/hooks/queries/useWeixin'
import { isImeComposing } from '@/lib/ime'
import { useTranslation } from '@/lib/use-translation'

const POLL_INTERVAL_MS = 1800

function isTerminalQrState(status: WeixinLoginStatusResponse['status'] | null): boolean {
    return status === 'confirmed'
        || status === 'already_connected'
        || status === 'expired'
        || status === 'failed'
}

export function formatWeixinGuardSummary(
    config: {
        quietHoursEnabled: boolean
        quietHoursStart: string
        quietHoursEnd: string
        suppressWhenWebActive: boolean
        cooldownMinutes: number
        maxProactivePerDay: number
    },
    t: (key: string, params?: Record<string, string | number>) => string
): string {
    const parts: string[] = [
        config.quietHoursEnabled
            ? t('weixin.guard.summary.quietOn', {
                start: config.quietHoursStart,
                end: config.quietHoursEnd
            })
            : t('weixin.guard.summary.quietOff')
    ]
    if (config.suppressWhenWebActive) {
        parts.push(t('weixin.guard.summary.suppressWeb'))
    }
    parts.push(t('weixin.guard.summary.cooldown', { minutes: config.cooldownMinutes }))
    parts.push(t('weixin.guard.summary.dailyCap', { max: config.maxProactivePerDay }))
    return parts.join(' · ')
}

export function WeixinChannelSection(props: {
    api: ApiClient
    workspaceUserId: string
    workspaceUserName: string
    compact?: boolean
    onOpenFullSettings?: () => void
}) {
    const { t } = useTranslation()
    const { binding, isLoading, error: loadError, refetch } = useWeixinBinding(props.api, props.workspaceUserId)
    const { updateConfig, sendTest, unbind, invalidate } = useWeixinMutations(props.api, props.workspaceUserId)

    const [qrSession, setQrSession] = useState<WeixinLoginStatusResponse | null>(null)
    const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
    const [qrBusy, setQrBusy] = useState(false)
    const [qrError, setQrError] = useState<string | null>(null)
    const [verifyCode, setVerifyCode] = useState('')
    const [verifyBusy, setVerifyBusy] = useState(false)
    const [testFeedback, setTestFeedback] = useState<{ ok: boolean; text: string } | null>(null)
    const loginReqIdRef = useRef(0)

    const activeQrUrl = qrSession?.qrcodeUrl ?? null
    const qrSessionKey = qrSession?.sessionKey ?? null
    const qrIsLive = Boolean(qrSession && !isTerminalQrState(qrSession.status))

    // Reset transient QR flow when switching workspace user.
    useEffect(() => {
        loginReqIdRef.current += 1
        setQrSession(null)
        setQrDataUrl(null)
        setQrError(null)
        setVerifyCode('')
        setTestFeedback(null)
    }, [props.workspaceUserId])

    // Render crisp monochrome QR data URL lazily only when a QR link is active.
    useEffect(() => {
        if (!activeQrUrl) {
            setQrDataUrl(null)
            return
        }
        let cancelled = false
        void (async () => {
            try {
                const mod = await import('qrcode')
                const qr = typeof mod.toDataURL === 'function' ? mod : mod.default
                if (!qr || typeof qr.toDataURL !== 'function') {
                    if (!cancelled) setQrDataUrl(null)
                    return
                }
                const url = await qr.toDataURL(activeQrUrl, {
                    width: 220,
                    margin: 1,
                    color: { dark: '#0b0b0b', light: '#ffffff' }
                })
                if (!cancelled) setQrDataUrl(url)
            } catch {
                if (!cancelled) setQrDataUrl(null)
            }
        })()
        return () => { cancelled = true }
    }, [activeQrUrl])

    // Poll hub for QR scan progress while login session is live.
    useEffect(() => {
        if (!qrSessionKey || !qrIsLive) return
        let cancelled = false
        const reqId = loginReqIdRef.current
        const pollOnce = () => {
            void props.api.getWeixinLoginStatus(props.workspaceUserId, qrSessionKey)
                .then((next) => {
                    if (cancelled || reqId !== loginReqIdRef.current) return
                    setQrError(null)
                    setQrSession(next)
                    if (next.status === 'confirmed' || next.status === 'already_connected') {
                        invalidate()
                        void refetch()
                    }
                })
                .catch((error: unknown) => {
                    if (cancelled || reqId !== loginReqIdRef.current) return
                    setQrError(readableError(error))
                })
        }
        const timer = window.setInterval(pollOnce, POLL_INTERVAL_MS)
        return () => {
            cancelled = true
            window.clearInterval(timer)
        }
    }, [props.api, props.workspaceUserId, qrSessionKey, qrIsLive, invalidate, refetch])

    const startQr = async (force = false) => {
        const reqId = ++loginReqIdRef.current
        // Clear any prior login session immediately so its poll interval stops
        // before the hub deletes the old sessionKey (avoids transient 404 errors).
        setQrSession(null)
        setQrDataUrl(null)
        setQrBusy(true)
        setQrError(null)
        setTestFeedback(null)
        setVerifyCode('')
        try {
            const started = await props.api.startWeixinLogin(props.workspaceUserId, force)
            if (reqId !== loginReqIdRef.current) return
            setQrSession({
                sessionKey: started.sessionKey,
                status: started.status,
                message: started.message,
                qrcodeUrl: started.qrcodeUrl
            })
        } catch (error) {
            if (reqId !== loginReqIdRef.current) return
            setQrError(readableError(error))
        } finally {
            if (reqId === loginReqIdRef.current) {
                setQrBusy(false)
            }
        }
    }

    const submitVerify = async () => {
        if (!qrSession || !verifyCode.trim() || verifyBusy) return
        setVerifyBusy(true)
        setQrError(null)
        try {
            const next = await props.api.submitWeixinVerifyCode(
                props.workspaceUserId,
                qrSession.sessionKey,
                verifyCode.trim()
            )
            setQrSession(next)
            setVerifyCode('')
        } catch (error) {
            setQrError(readableError(error))
        } finally {
            setVerifyBusy(false)
        }
    }

    const handleSendTest = async () => {
        setTestFeedback(null)
        try {
            const result = await sendTest.mutateAsync()
            setTestFeedback({
                ok: result.ok,
                text: result.ok ? t('weixin.test.success') : (result.error ?? 'Failed')
            })
        } catch (error) {
            setTestFeedback({ ok: false, text: readableError(error) })
        }
    }

    const handleUnbind = async () => {
        setTestFeedback(null)
        setQrSession(null)
        setQrError(null)
        try {
            await unbind.mutateAsync()
        } catch {
            // Shown via mutationError below.
        }
    }

    const toggleAlertType = (type: WeixinAlertType) => {
        if (!binding || updateConfig.isPending) return
        const has = binding.config.alertTypes.includes(type)
        const next = has
            ? binding.config.alertTypes.filter((item) => item !== type)
            : [...binding.config.alertTypes, type]
        updateConfig.mutate({ alertTypes: next })
    }

    const showQrFlow = Boolean(qrSession && qrSession.status !== 'confirmed' && qrSession.status !== 'already_connected')
    const mutedUntil = binding?.config.mutedUntil && binding.config.mutedUntil > Date.now()
        ? binding.config.mutedUntil
        : null

    const windowStatusText = binding
        ? binding.windowState === 'active'
            ? t('weixin.window.active')
            : binding.windowState === 'unactivated'
                ? t('weixin.window.unactivated')
                : t('weixin.window.stale')
        : null

    const mutationError = updateConfig.error ?? unbind.error

    return (
        <div className={props.compact ? 'flex flex-col gap-6' : 'flex flex-col gap-10'}>
            <SettingsSection
                title={t('weixin.scope.label', { name: props.workspaceUserName })}
                description={!binding ? t('weixin.unbound.desc') : undefined}
            >
                {isLoading ? (
                    <p className="py-4 text-[13px] text-[var(--app-hint)]">{t('common.loading')}</p>
                ) : loadError ? (
                    <p role="alert" className="py-3 text-[13px] text-[var(--app-accent)]">{loadError}</p>
                ) : showQrFlow && qrSession ? (
                    <div className="pw-ledger border-b border-[var(--app-border)] py-4">
                        {qrSession.status === 'need_verifycode' ? (
                            <div className="flex flex-col gap-3">
                                <div className="flex items-center gap-2 text-[15px] font-medium text-[var(--app-fg)]">
                                    <span className="h-2 w-2 rounded-full bg-[var(--app-fg)] animate-pulse" />
                                    {t('weixin.qr.verifyTitle')}
                                </div>
                                <p className="text-[13px] text-[var(--app-hint)]">{qrSession.message}</p>
                                <div className="flex flex-wrap items-end gap-3">
                                    <input
                                        type="text"
                                        inputMode="numeric"
                                        value={verifyCode}
                                        onChange={(e) => setVerifyCode(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (isImeComposing(e)) return
                                            if (e.key === 'Enter') {
                                                e.preventDefault()
                                                void submitVerify()
                                            }
                                        }}
                                        placeholder={t('weixin.qr.verifyPlaceholder')}
                                        className="w-40 border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-[17px] font-semibold tracking-[0.14em] text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:border-[var(--app-accent)] focus:outline-none"
                                    />
                                    <Button
                                        type="button"
                                        size="sm"
                                        disabled={!verifyCode.trim() || verifyBusy}
                                        onClick={() => void submitVerify()}
                                    >
                                        {verifyBusy ? t('weixin.action.submittingVerify') : t('weixin.action.submitVerify')}
                                    </Button>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        onClick={() => setQrSession(null)}
                                    >
                                        {t('weixin.action.cancel')}
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <div className="flex flex-wrap items-center gap-5">
                                <div className="flex h-44 w-44 shrink-0 items-center justify-center border border-[var(--app-rule)] bg-white p-2">
                                    {qrDataUrl ? (
                                        <img src={qrDataUrl} alt={t('weixin.qr.title')} className="h-full w-full object-contain" />
                                    ) : (
                                        <span className="text-xs text-[var(--app-hint)]">{t('common.loading')}</span>
                                    )}
                                </div>
                                <div className="min-w-[200px] flex-1 space-y-2.5">
                                    <div className="flex items-center gap-2 text-[15px] font-medium text-[var(--app-fg)]">
                                        <span className={`h-2 w-2 rounded-full ${qrSession.status === 'failed' || qrSession.status === 'expired' ? 'bg-[var(--app-accent)]' : 'bg-[var(--app-fg)] animate-pulse'}`} />
                                        {qrSession.status === 'scaned' ? t('weixin.qr.scaned') : t('weixin.qr.wait')}
                                    </div>
                                    <p className={`text-[13px] ${qrSession.status === 'failed' || qrSession.status === 'expired' ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                                        {qrSession.message}
                                    </p>
                                    {qrSession.status === 'wait' || qrSession.status === 'scaned' ? (
                                        <p className="text-xs text-[var(--app-hint)]">
                                            {t('weixin.qr.stayHint')}
                                        </p>
                                    ) : null}
                                    {qrSession.qrcodeUrl ? (
                                        <a
                                            href={qrSession.qrcodeUrl}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="pw-underline inline-block break-all font-mono text-xs text-[var(--app-fg)]"
                                        >
                                            {t('weixin.qr.fallback')}
                                        </a>
                                    ) : null}
                                    <div className="flex flex-wrap gap-2 pt-1">
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            disabled={qrBusy}
                                            onClick={() => void startQr(true)}
                                        >
                                            {t('weixin.action.refreshQr')}
                                        </Button>
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            onClick={() => setQrSession(null)}
                                        >
                                            {t('weixin.action.cancel')}
                                        </Button>
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                ) : !binding ? (
                    <>
                        <SettingsRow
                            label={t('weixin.status.unbound')}
                            description={t('weixin.qr.title')}
                            trailing={(
                                <Button
                                    type="button"
                                    size="sm"
                                    disabled={qrBusy}
                                    onClick={() => void startQr(false)}
                                >
                                    {qrBusy ? t('common.loading') : t('weixin.action.startQr')}
                                </Button>
                            )}
                        />
                        <SettingsRow
                            label={t('weixin.cli.label')}
                            description={t('weixin.cli.hint')}
                            trailing={<code className="font-mono text-xs text-[var(--app-fg)]">dugong weixin login</code>}
                        />
                    </>
                ) : (
                    <>
                        <div className={`flex min-h-12 flex-wrap items-center justify-between gap-4 ${settingsRowClass}`}>
                            <div className="min-w-0">
                                <div className="inline-flex items-center gap-2 text-[15px] text-[var(--app-fg)]">
                                    <span className={`h-2 w-2 shrink-0 rounded-full ${binding.status === 'active' && binding.windowState === 'active' ? 'bg-[var(--app-fg)]' : 'bg-[var(--app-accent)]'}`} />
                                    <span>{t(`weixin.status.${binding.status}`)} · {binding.userIdMasked}</span>
                                </div>
                                <div className={`mt-0.5 text-[13px] leading-snug ${binding.status === 'expired' || binding.windowState !== 'active' ? 'text-[var(--app-accent)]' : 'text-[var(--app-hint)]'}`}>
                                    {binding.status === 'expired'
                                        ? t('weixin.expired.desc')
                                        : windowStatusText}
                                </div>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                                {binding.status === 'expired' ? (
                                    <Button
                                        type="button"
                                        size="sm"
                                        disabled={qrBusy}
                                        onClick={() => void startQr(true)}
                                    >
                                        {t('weixin.action.reconnect')}
                                    </Button>
                                ) : (
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        disabled={sendTest.isPending}
                                        onClick={() => void handleSendTest()}
                                    >
                                        {sendTest.isPending ? t('weixin.action.sendingTest') : t('weixin.action.sendTest')}
                                    </Button>
                                )}
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="destructive"
                                    disabled={unbind.isPending}
                                    onClick={() => void handleUnbind()}
                                >
                                    {unbind.isPending ? t('weixin.action.unbinding') : t('weixin.action.unbind')}
                                </Button>
                            </div>
                        </div>

                        {binding.status === 'active' && binding.windowState === 'unactivated' ? (
                            <SettingsRow
                                label={t('weixin.wake.title')}
                                description={t('weixin.wake.desc')}
                            />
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
                                        disabled={updateConfig.isPending}
                                        onClick={() => updateConfig.mutate({ mutedUntil: null })}
                                    >
                                        {t('weixin.guard.unmute')}
                                    </Button>
                                )}
                            />
                        ) : null}
                    </>
                )}

                {qrError ? (
                    <p role="alert" className="pt-2 text-[13px] text-[var(--app-accent)]">{qrError}</p>
                ) : null}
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
                                if (!updateConfig.isPending) updateConfig.mutate({ alertsEnabled: checked })
                            }}
                        />

                        {binding.config.alertsEnabled ? (
                            <div className="pw-ledger py-3.5">
                                <div className="text-xs font-semibold text-[var(--app-hint)]">{t('weixin.alerts.types')}</div>
                                <div className="mt-2.5 flex flex-wrap gap-2">
                                    {WEIXIN_ALERT_TYPES.map((type) => {
                                        const active = binding.config.alertTypes.includes(type)
                                        return (
                                            <button
                                                key={type}
                                                type="button"
                                                disabled={updateConfig.isPending}
                                                onClick={() => toggleAlertType(type)}
                                                className={settingsPillClass(active)}
                                            >
                                                {t(`weixin.alerts.type.${type}`)}
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>
                        ) : null}

                        <details className={`group ${settingsRowClass}`} data-testid="weixin-advanced-guard">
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
                                        if (!updateConfig.isPending) updateConfig.mutate({ quietHoursEnabled: checked })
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
                                                disabled={updateConfig.isPending}
                                                onChange={(e) => {
                                                    if (e.target.value) updateConfig.mutate({ quietHoursStart: e.target.value })
                                                }}
                                                className="border-0 border-b border-[var(--app-rule)] bg-transparent py-0.5 font-mono text-xs text-[var(--app-fg)] focus:border-[var(--app-accent)] focus:outline-none"
                                            />
                                            <span className="text-xs text-[var(--app-hint)]">{t('weixin.guard.to')}</span>
                                            <input
                                                type="time"
                                                aria-label={`${t('weixin.guard.quietHours')} end`}
                                                value={binding.config.quietHoursEnd}
                                                disabled={updateConfig.isPending}
                                                onChange={(e) => {
                                                    if (e.target.value) updateConfig.mutate({ quietHoursEnd: e.target.value })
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
                                        if (!updateConfig.isPending) updateConfig.mutate({ suppressWhenWebActive: checked })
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
                                                disabled={updateConfig.isPending}
                                                onClick={() => updateConfig.mutate({ cooldownMinutes: mins })}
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
                                                disabled={updateConfig.isPending}
                                                onClick={() => updateConfig.mutate({ maxProactivePerDay: cap })}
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
                                    label={t('weixin.commands.section')}
                                    description={t('weixin.commands.desc')}
                                />

                                <div className={`flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${settingsRowClass}`}>
                                    <div className="min-w-0">
                                        <div className="text-[15px] text-[var(--app-fg)]">{t('weixin.cli.statusLabel')}</div>
                                        <div className="mt-0.5 text-[13px] leading-snug text-[var(--app-hint)]">{t('weixin.cli.statusHint')}</div>
                                    </div>
                                    <code className="shrink-0 font-mono text-xs text-[var(--app-fg)]">dugong weixin status</code>
                                </div>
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
            ) : null}
        </div>
    )
}
