import type { CSSProperties } from 'react'
import { useCallback, useEffect, useId, useState } from 'react'
import { AUTH_PASSWORD_MIN_LENGTH, type AuthBootstrapCandidate, type AuthStatusResponse, type AuthUser } from '@hapi/protocol'
import { ApiClient } from '@/api/client'
import { LanguageSwitcher } from '@/components/LanguageSwitcher'
import { DugongMark } from '@/components/SidebarHeader'
import { Spinner } from '@/components/Spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/use-translation'
import type { ServerUrlResult } from '@/hooks/useServerUrl'
import type { AuthResponse } from '@/types/api'

type LoginPromptProps = {
    mode?: 'login' | 'bind'
    activationToken?: string | null
    onSessionLogin?: (token: string, user?: AuthUser) => void
    onLogin?: (token: string) => void
    onBind?: (credentials: string | { username: string; password: string }) => Promise<void>
    onClearActivation?: () => void
    baseUrl: string
    serverUrl: string | null
    setServerUrl: (input: string) => ServerUrlResult
    clearServerUrl: () => void
    requireServerUrl?: boolean
    error?: string | null
}

function extractAuthUser(auth: AuthResponse): AuthUser | undefined {
    const raw = auth.user
    if (!raw || typeof raw.id !== 'string' || !raw.role || !raw.workspaceUserId) {
        return undefined
    }
    return {
        id: raw.id,
        username: raw.username ?? raw.name ?? raw.id,
        name: raw.name ?? raw.firstName ?? raw.username ?? raw.id,
        role: raw.role,
        pilot: raw.pilot === true,
        namespace: raw.namespace ?? 'default',
        workspaceUserId: raw.workspaceUserId,
        mustChangePassword: raw.mustChangePassword === true
    }
}

/** The template's spacing: page margin, left column start, the rule, the gap beside it. */
const LAYOUT = {
    '--s1': 'clamp(16px, 2.4vw, 32px)',
    '--s2': 'max(var(--s1), 31vw - 110px)',
    '--s3': 'max(112px, 40vw - 40px)',
    '--s4': 'clamp(10px, 1.1vw, 16px)',
} as CSSProperties

const FIELD_CLASS = 'w-full rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent pb-[9px] pt-2 text-[17px] leading-[1.3] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] disabled:opacity-50'

export function LoginPrompt(props: LoginPromptProps) {
    const { t } = useTranslation()
    const isBindMode = props.mode === 'bind'
    const isActivationMode = Boolean(props.activationToken) && !isBindMode

    const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null)
    const [statusLoading, setStatusLoading] = useState(false)

    // Password login fields
    const [username, setUsername] = useState('')
    const [password, setPassword] = useState('')

    // Bootstrap setup fields (only when hub has 0 activated admins)
    const [bootstrapToken, setBootstrapToken] = useState('')
    const [bootstrapStep, setBootstrapStep] = useState<'token' | 'account'>('token')
    const [bootstrapCandidates, setBootstrapCandidates] = useState<AuthBootstrapCandidate[]>([])
    const [selectedClaimId, setSelectedClaimId] = useState<string>('')
    const [setupUsername, setSetupUsername] = useState('')
    const [setupName, setSetupName] = useState('')
    const [setupPassword, setSetupPassword] = useState('')
    const [setupConfirmPassword, setSetupConfirmPassword] = useState('')

    // Activation link fields
    const [activationInfo, setActivationInfo] = useState<{ username: string; name: string } | null>(null)
    const [activationLoading, setActivationLoading] = useState(false)
    const [activationPassword, setActivationPassword] = useState('')
    const [activationConfirmPassword, setActivationConfirmPassword] = useState('')

    // Legacy access token fallback (only for bind mode before password auth is initialized)
    const [accessToken, setAccessToken] = useState('')

    const [isLoading, setIsLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [isServerDialogOpen, setIsServerDialogOpen] = useState(false)
    const [serverInput, setServerInput] = useState(props.serverUrl ?? '')
    const [serverError, setServerError] = useState<string | null>(null)
    const formId = useId()

    // Fetch hub auth mode (`setup` vs `password`) whenever baseUrl changes.
    useEffect(() => {
        if (props.requireServerUrl && !props.serverUrl) {
            setAuthStatus(null)
            return
        }
        let cancelled = false
        setStatusLoading(true)
        const client = new ApiClient('', { baseUrl: props.baseUrl })
        void client.getAuthStatus()
            .then((status) => {
                if (!cancelled) {
                    setAuthStatus(status)
                    setError(null)
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setAuthStatus({ mode: 'password', hasExistingWorkspaceUsers: false, telegramEnabled: false })
                }
            })
            .finally(() => {
                if (!cancelled) setStatusLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [props.baseUrl, props.requireServerUrl, props.serverUrl])

    // Inspect one-time activation token when opened via `/?activate=...`
    useEffect(() => {
        if (!isActivationMode || !props.activationToken) {
            setActivationInfo(null)
            return
        }
        let cancelled = false
        setActivationLoading(true)
        setError(null)
        const client = new ApiClient('', { baseUrl: props.baseUrl })
        void client.inspectActivationToken(props.activationToken)
            .then((info) => {
                if (!cancelled) {
                    setActivationInfo(info)
                }
            })
            .catch((e) => {
                if (!cancelled) {
                    setActivationInfo(null)
                    setError(e instanceof Error ? e.message : t('login.activate.invalid'))
                }
            })
            .finally(() => {
                if (!cancelled) setActivationLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [isActivationMode, props.activationToken, props.baseUrl, t])

    const isSetupMode = !isBindMode && !isActivationMode && authStatus?.mode === 'setup'
    const usePasswordForBind = isBindMode && authStatus?.mode !== 'setup'

    const selectCandidate = useCallback((candidateId: string, candidates: AuthBootstrapCandidate[]) => {
        setSelectedClaimId(candidateId)
        const chosen = candidates.find((entry) => entry.id === candidateId)
        if (chosen) {
            setSetupUsername(chosen.username)
            setSetupName(chosen.name)
        } else {
            setSetupUsername('')
            setSetupName('')
        }
    }, [])

    const handleSubmit = useCallback(async (e: React.FormEvent) => {
        e.preventDefault()

        if (!isBindMode && props.requireServerUrl && !props.serverUrl) {
            setServerError(t('login.server.required'))
            setIsServerDialogOpen(true)
            return
        }

        setError(null)
        const client = new ApiClient('', { baseUrl: props.baseUrl })

        // 1. One-time activation / password reset link
        if (isActivationMode && props.activationToken) {
            if (activationPassword.length < AUTH_PASSWORD_MIN_LENGTH) {
                setError(t('login.error.passwordMinLength'))
                return
            }
            if (activationPassword !== activationConfirmPassword) {
                setError(t('login.error.passwordMismatch'))
                return
            }
            setIsLoading(true)
            try {
                const auth = await client.activateAccount({
                    token: props.activationToken,
                    password: activationPassword
                })
                props.onSessionLogin?.(auth.token, extractAuthUser(auth))
            } catch (err) {
                setError(err instanceof Error ? err.message : t('login.activate.failed'))
            } finally {
                setIsLoading(false)
            }
            return
        }

        // 2. One-time initial admin bootstrap setup
        if (isSetupMode) {
            if (bootstrapStep === 'token') {
                const trimmed = bootstrapToken.trim()
                if (!trimmed) {
                    setError(t('login.error.enterToken'))
                    return
                }
                setIsLoading(true)
                try {
                    const res = await client.bootstrapInspect(trimmed)
                    setBootstrapCandidates(res.candidates)
                    if (res.candidates.length > 0) {
                        const preferred = res.candidates.find((c) => c.role === 'admin') ?? res.candidates[0]!
                        selectCandidate(preferred.id, res.candidates)
                    } else {
                        selectCandidate('', [])
                    }
                    setBootstrapStep('account')
                } catch (err) {
                    setError(err instanceof Error ? err.message : t('login.error.authFailed'))
                } finally {
                    setIsLoading(false)
                }
                return
            }

            if (!setupUsername.trim()) {
                setError(t('login.error.enterUsername'))
                return
            }
            if (setupPassword.length < AUTH_PASSWORD_MIN_LENGTH) {
                setError(t('login.error.passwordMinLength'))
                return
            }
            if (setupPassword !== setupConfirmPassword) {
                setError(t('login.error.passwordMismatch'))
                return
            }
            setIsLoading(true)
            try {
                const auth = await client.bootstrapComplete({
                    accessToken: bootstrapToken.trim(),
                    ...(selectedClaimId ? { claimUserId: selectedClaimId } : {}),
                    username: setupUsername.trim(),
                    ...(setupName.trim() ? { name: setupName.trim() } : {}),
                    password: setupPassword
                })
                props.onSessionLogin?.(auth.token, extractAuthUser(auth))
            } catch (err) {
                setError(err instanceof Error ? err.message : t('login.error.authFailed'))
            } finally {
                setIsLoading(false)
            }
            return
        }

        // 3. Telegram bind mode
        if (isBindMode) {
            if (!props.onBind) {
                setError(t('login.error.bindingUnavailable'))
                return
            }
            setIsLoading(true)
            try {
                if (usePasswordForBind) {
                    if (!username.trim() || !password) {
                        setError(t('login.error.enterCredentials'))
                        return
                    }
                    await props.onBind({ username: username.trim(), password })
                } else {
                    const trimmed = accessToken.trim()
                    if (!trimmed) {
                        setError(t('login.error.enterToken'))
                        return
                    }
                    await props.onBind(trimmed)
                }
            } catch (err) {
                setError(err instanceof Error ? err.message : t('login.error.bindFailed'))
            } finally {
                setIsLoading(false)
            }
            return
        }

        // 4. Standard username + password login
        if (!username.trim() || !password) {
            setError(t('login.error.enterCredentials'))
            return
        }
        setIsLoading(true)
        try {
            const auth = await client.loginWithPassword({
                username: username.trim(),
                password
            })
            if (props.onSessionLogin) {
                props.onSessionLogin(auth.token, extractAuthUser(auth))
            } else {
                setError(t('login.error.loginUnavailable'))
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : t('login.error.authFailed'))
        } finally {
            setIsLoading(false)
        }
    }, [
        accessToken,
        activationConfirmPassword,
        activationPassword,
        bootstrapStep,
        bootstrapToken,
        isActivationMode,
        isBindMode,
        isSetupMode,
        password,
        props,
        selectCandidate,
        selectedClaimId,
        setupConfirmPassword,
        setupName,
        setupPassword,
        setupUsername,
        t,
        usePasswordForBind,
        username
    ])

    useEffect(() => {
        if (!isServerDialogOpen) {
            return
        }
        setServerInput(props.serverUrl ?? '')
    }, [isServerDialogOpen, props.serverUrl])

    const handleSaveServer = useCallback((e: React.FormEvent) => {
        e.preventDefault()
        const result = props.setServerUrl(serverInput)
        if (!result.ok) {
            setServerError(result.error)
            return
        }
        setServerError(null)
        setServerInput(result.value)
        setIsServerDialogOpen(false)
    }, [props, serverInput])

    const handleClearServer = useCallback(() => {
        props.clearServerUrl()
        setServerInput('')
        setServerError(null)
        setIsServerDialogOpen(false)
    }, [props])

    const handleServerDialogOpenChange = useCallback((open: boolean) => {
        setIsServerDialogOpen(open)
        if (!open) {
            setServerError(null)
        }
    }, [])

    const displayError = error || props.error
    const serverSummary = props.serverUrl ?? `${props.baseUrl} ${t('login.server.default')}`

    const eyebrowLabel = isBindMode
        ? t('login.bind.title')
        : isActivationMode
            ? t('login.activate.badge')
            : isSetupMode
                ? t('login.setup.badge')
                : t('login.badge')

    const submitLabel = isBindMode
        ? t('login.bind.submit')
        : isActivationMode
            ? t('login.activate.submit')
            : isSetupMode
                ? (bootstrapStep === 'token' ? t('login.setup.verifyToken') : t('login.setup.complete'))
                : t('login.submit')

    const canSubmit = !isLoading && !statusLoading && !activationLoading && (
        isActivationMode
            ? Boolean(activationInfo && activationPassword.length >= 6 && activationConfirmPassword.length >= 6)
            : isSetupMode
                ? (bootstrapStep === 'token'
                    ? bootstrapToken.trim().length > 0
                    : setupUsername.trim().length >= 2 && setupPassword.length >= 6 && setupConfirmPassword.length >= 6)
                : isBindMode && !usePasswordForBind
                    ? accessToken.trim().length > 0
                    : username.trim().length > 0 && password.length > 0
    )

    return (
        <div className="h-full overflow-y-auto overflow-x-hidden bg-[var(--app-bg)] text-[var(--app-fg)]">
            <div className="relative flex min-h-full flex-col pb-[clamp(28px,6vh,72px)]" style={LAYOUT}>
                <span aria-hidden="true" className="pw-rule-down absolute bottom-0 left-[var(--s3)] top-0 w-px bg-[var(--app-rule)]" />

                <div className="relative h-16 shrink-0">
                    <div className="absolute left-[var(--s2)] top-[14px]">
                        <DugongMark />
                    </div>
                    <p className="pw-eyebrow absolute left-[calc(var(--s3)+var(--s4))] right-[calc(var(--s1)+44px)] top-[20px] grid gap-0.5">
                        <span>{t('login.tagline')}</span>
                        <span className="text-[var(--app-hint)]">© {new Date().getFullYear()}</span>
                    </p>
                    <div className="absolute right-[var(--s1)] top-[14px]">
                        <LanguageSwitcher />
                    </div>
                </div>

                <div className="mt-auto pt-10">
                    <p className="pw-eyebrow pw-post-in w-[var(--s3)] pb-3 pl-[var(--s2)] pr-[var(--s4)]" style={{ '--post-from': '44px' } as CSSProperties}>
                        {eyebrowLabel}
                    </p>

                    <h1 aria-label={t('login.title')} className="pw-display whitespace-nowrap text-[clamp(84px,min(15vw,26vh),240px)]">
                        <span className="inline-block w-[calc(var(--s3)-var(--s4))] text-right">
                            <span className="pw-post-in inline-block" style={{ '--post-from': '44px' } as CSSProperties}>du</span>
                        </span>
                        <span className="pw-post-in ml-[calc(var(--s4)*2)] inline-block" style={{ '--post-from': '-44px', '--i': 1 } as CSSProperties}>gong</span>
                    </h1>

                    <div
                        className="pw-post-in ml-[calc(var(--s3)+var(--s4))] mr-[var(--s1)] mt-[clamp(28px,6vh,56px)] max-w-[420px]"
                        style={{ '--post-from': '-44px', '--i': 3 } as CSSProperties}
                    >
                        <form id={formId} onSubmit={handleSubmit} aria-label={t('login.subtitle')} className="space-y-5">
                            {isActivationMode ? (
                                activationLoading ? (
                                    <div className="flex items-center gap-2 text-sm text-[var(--app-hint)]">
                                        <Spinner size="sm" label={null} />
                                        <span>{t('loading')}</span>
                                    </div>
                                ) : activationInfo ? (
                                    <>
                                        <div className="border-b border-[var(--app-border)] pb-3">
                                            <div className="pw-eyebrow text-[var(--app-hint)]">{t('login.activate.account')}</div>
                                            <div className="mt-1 text-[17px] font-medium text-[var(--app-fg)]">
                                                {activationInfo.name} <span className="text-[14px] text-[var(--app-hint)]">@{activationInfo.username}</span>
                                            </div>
                                        </div>
                                        <label className="grid gap-1.5">
                                            <span className="pw-eyebrow">{t('login.password.new')}</span>
                                            <input
                                                type="password"
                                                value={activationPassword}
                                                onChange={(e) => setActivationPassword(e.target.value)}
                                                autoComplete="new-password"
                                                disabled={isLoading}
                                                className={FIELD_CLASS}
                                            />
                                        </label>
                                        <label className="grid gap-1.5">
                                            <span className="pw-eyebrow">{t('login.password.confirm')}</span>
                                            <input
                                                type="password"
                                                value={activationConfirmPassword}
                                                onChange={(e) => setActivationConfirmPassword(e.target.value)}
                                                autoComplete="new-password"
                                                disabled={isLoading}
                                                className={FIELD_CLASS}
                                            />
                                        </label>
                                    </>
                                ) : null
                            ) : isSetupMode ? (
                                bootstrapStep === 'token' ? (
                                    <>
                                        <p className="text-[13px] leading-snug text-[var(--app-hint)]">
                                            {authStatus?.hasExistingWorkspaceUsers
                                                ? t('login.setup.existingHint')
                                                : t('login.setup.freshHint')}
                                        </p>
                                        <label className="grid gap-1.5">
                                            <span className="pw-eyebrow">{t('login.placeholder')}</span>
                                            <input
                                                type="password"
                                                value={bootstrapToken}
                                                onChange={(e) => setBootstrapToken(e.target.value)}
                                                autoComplete="off"
                                                disabled={isLoading}
                                                className={FIELD_CLASS}
                                            />
                                        </label>
                                    </>
                                ) : (
                                    <>
                                        {bootstrapCandidates.length > 0 ? (
                                            <div className="space-y-2">
                                                <div className="pw-eyebrow text-[var(--app-hint)]">{t('login.setup.pickAdmin')}</div>
                                                <div className="flex flex-wrap gap-2">
                                                    {bootstrapCandidates.map((candidate) => {
                                                        const active = selectedClaimId === candidate.id
                                                        return (
                                                            <button
                                                                key={candidate.id}
                                                                type="button"
                                                                onClick={() => selectCandidate(candidate.id, bootstrapCandidates)}
                                                                className={`rounded-full border px-3 py-1 text-[13px] font-semibold transition-colors ${active
                                                                    ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                                    : 'border-[var(--app-border)] text-[var(--app-fg)] hover:border-[var(--app-fg)]'}`}
                                                            >
                                                                {candidate.name}
                                                            </button>
                                                        )
                                                    })}
                                                    <button
                                                        type="button"
                                                        onClick={() => selectCandidate('', bootstrapCandidates)}
                                                        className={`rounded-full border px-3 py-1 text-[13px] font-semibold transition-colors ${selectedClaimId === ''
                                                            ? 'border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)]'
                                                            : 'border-[var(--app-border)] text-[var(--app-hint)] hover:border-[var(--app-fg)] hover:text-[var(--app-fg)]'}`}
                                                    >
                                                        {t('login.setup.createNew')}
                                                    </button>
                                                </div>
                                                {bootstrapCandidates.length > 1 ? (
                                                    <p className="text-[12.5px] leading-snug text-[var(--app-hint)]">
                                                        {t('login.setup.autoActivateHint')}
                                                    </p>
                                                ) : null}
                                            </div>
                                        ) : null}

                                        <label className="grid gap-1.5">
                                            <span className="pw-eyebrow">{t('login.username')}</span>
                                            <input
                                                type="text"
                                                value={setupUsername}
                                                onChange={(e) => setSetupUsername(e.target.value)}
                                                autoComplete="username"
                                                disabled={isLoading}
                                                placeholder="admin"
                                                className={FIELD_CLASS}
                                            />
                                        </label>
                                        <label className="grid gap-1.5">
                                            <span className="pw-eyebrow">{t('login.displayName')}</span>
                                            <input
                                                type="text"
                                                value={setupName}
                                                onChange={(e) => setSetupName(e.target.value)}
                                                disabled={isLoading}
                                                className={FIELD_CLASS}
                                            />
                                        </label>
                                        <label className="grid gap-1.5">
                                            <span className="pw-eyebrow">{t('login.password')}</span>
                                            <input
                                                type="password"
                                                value={setupPassword}
                                                onChange={(e) => setSetupPassword(e.target.value)}
                                                autoComplete="new-password"
                                                disabled={isLoading}
                                                className={FIELD_CLASS}
                                            />
                                        </label>
                                        <label className="grid gap-1.5">
                                            <span className="pw-eyebrow">{t('login.password.confirm')}</span>
                                            <input
                                                type="password"
                                                value={setupConfirmPassword}
                                                onChange={(e) => setSetupConfirmPassword(e.target.value)}
                                                autoComplete="new-password"
                                                disabled={isLoading}
                                                className={FIELD_CLASS}
                                            />
                                        </label>
                                    </>
                                )
                            ) : isBindMode && !usePasswordForBind ? (
                                <label className="grid gap-1.5">
                                    <span className="pw-eyebrow">{t('login.placeholder')}</span>
                                    <input
                                        type="password"
                                        value={accessToken}
                                        onChange={(e) => setAccessToken(e.target.value)}
                                        autoComplete="current-password"
                                        disabled={isLoading}
                                        className={FIELD_CLASS}
                                    />
                                </label>
                            ) : (
                                <>
                                    {!isBindMode && authStatus?.hasExistingWorkspaceUsers === true ? (
                                        <div
                                            data-testid="default-password-notice"
                                            className="border-l-2 border-[var(--app-accent)] pl-3 text-[13px] leading-snug text-[var(--app-fg)]"
                                        >
                                            {t('login.defaultPasswordNotice')}
                                        </div>
                                    ) : null}
                                    <label className="grid gap-1.5">
                                        <span className="pw-eyebrow">{t('login.username')}</span>
                                        <input
                                            type="text"
                                            value={username}
                                            onChange={(e) => setUsername(e.target.value)}
                                            autoComplete="username"
                                            autoFocus
                                            disabled={isLoading}
                                            className={FIELD_CLASS}
                                        />
                                    </label>
                                    <label className="grid gap-1.5">
                                        <span className="pw-eyebrow">{t('login.password')}</span>
                                        <input
                                            type="password"
                                            value={password}
                                            onChange={(e) => setPassword(e.target.value)}
                                            autoComplete="current-password"
                                            disabled={isLoading}
                                            className={FIELD_CLASS}
                                        />
                                    </label>
                                </>
                            )}

                            {displayError ? (
                                <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                                    {displayError}
                                </div>
                            ) : null}
                        </form>

                        <div className="mt-[clamp(22px,4vh,40px)] flex flex-wrap items-center gap-x-[26px] gap-y-3.5 max-[700px]:flex-col max-[700px]:items-start">
                            <Button type="submit" form={formId} size="lg" disabled={!canSubmit} aria-busy={isLoading} className="gap-2">
                                {isLoading ? (
                                    <>
                                        <Spinner size="sm" label={null} className="text-[var(--app-button-text)]" />
                                        {isBindMode ? t('login.bind.submitting') : t('login.submitting')}
                                    </>
                                ) : (
                                    submitLabel
                                )}
                            </Button>

                            {isActivationMode && props.onClearActivation ? (
                                <button type="button" onClick={props.onClearActivation} className="pw-underline text-sm font-semibold">
                                    {t('login.backToSignIn')}
                                </button>
                            ) : null}

                            {isSetupMode && bootstrapStep === 'account' ? (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setBootstrapStep('token')
                                        setError(null)
                                    }}
                                    className="pw-underline text-sm font-semibold"
                                >
                                    {t('common.back')}
                                </button>
                            ) : null}

                            {!isBindMode ? (
                                <div className="flex flex-wrap items-center gap-x-[22px] gap-y-2 text-sm font-semibold">
                                    <a href="https://github.com/ykz9527/dugong#readme" target="_blank" rel="noopener noreferrer" className="pw-underline">
                                        {t('login.help')}
                                    </a>
                                    <Dialog open={isServerDialogOpen} onOpenChange={handleServerDialogOpenChange}>
                                        <DialogTrigger asChild>
                                            <button type="button" className="pw-underline">
                                                Hub {props.serverUrl ? `${t('login.server.custom')}` : `${t('login.server.default')}`}
                                            </button>
                                        </DialogTrigger>
                                        <DialogContent className="max-w-md">
                                            <DialogHeader>
                                                <DialogTitle>{t('login.server.title')}</DialogTitle>
                                                <DialogDescription>
                                                    {t('login.server.description')}
                                                </DialogDescription>
                                            </DialogHeader>
                                            <form onSubmit={handleSaveServer} className="space-y-5">
                                                <div className="text-xs text-[var(--app-hint)]">
                                                    {t('login.server.current')} {serverSummary}
                                                </div>
                                                <label className="grid gap-1.5">
                                                    <span className="pw-eyebrow">{t('login.server.origin')}</span>
                                                    <input
                                                        type="url"
                                                        value={serverInput}
                                                        onChange={(e) => {
                                                            setServerInput(e.target.value)
                                                            setServerError(null)
                                                        }}
                                                        placeholder={t('login.server.placeholder')}
                                                        className={FIELD_CLASS}
                                                    />
                                                    <span className="text-xs text-[var(--app-hint)]">
                                                        {t('login.server.hint')}
                                                    </span>
                                                </label>

                                                {serverError ? (
                                                    <div role="alert" className="text-[13px] text-[var(--app-accent)]">
                                                        {serverError}
                                                    </div>
                                                ) : null}

                                                <div className="flex items-center justify-end gap-2">
                                                    {props.serverUrl ? (
                                                        <Button type="button" variant="outline" onClick={handleClearServer}>
                                                            {t('login.server.useSameOrigin')}
                                                        </Button>
                                                    ) : null}
                                                    <Button type="submit">
                                                        {t('login.server.save')}
                                                    </Button>
                                                </div>
                                            </form>
                                        </DialogContent>
                                    </Dialog>
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    )
}
