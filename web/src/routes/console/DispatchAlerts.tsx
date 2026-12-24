import { useState } from 'react'
import { useTranslation } from '@/lib/use-translation'
import type { DispatchAlert } from './alerts'

const VISIBLE = 3

/** Every problem on its own row; the rest fold behind a line that names them. */
export function DispatchAlerts(props: { alerts: DispatchAlert[]; onAct: (alert: DispatchAlert) => void; onMute: (keys: string[]) => void }) {
    const { t } = useTranslation()
    const [expanded, setExpanded] = useState(false)
    const { alerts, onAct, onMute } = props
    if (alerts.length === 0) return null
    const hidden = alerts.slice(VISIBLE)
    const visible = expanded ? alerts : alerts.slice(0, VISIBLE)
    const label = (alert: DispatchAlert) => t(`console.dispatch.alert.label.${alert.kind}`)

    return (
        <div
            role="status"
            data-testid="dispatch-system-alert"
            className="divide-y divide-[var(--app-border)] border-l-2 border-[var(--app-accent)] bg-[var(--app-subtle-bg)] text-[13px]"
        >
            {visible.map((alert) => (
                <div key={alert.id} data-alert={alert.kind} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-3.5 py-2 sm:grid-cols-[88px_1fr_auto]">
                    <span className={`font-semibold ${alert.minor ? 'text-[var(--app-hint)]' : 'text-[var(--app-accent)]'}`}>{label(alert)}</span>
                    <span className="order-last col-span-2 min-w-0 text-[var(--app-fg)] [overflow-wrap:anywhere] sm:order-none sm:col-span-1">
                        {t(alert.message.key, alert.message.params)}
                    </span>
                    <span className="flex shrink-0 items-center gap-3">
                        {alert.mutes ? (
                            <button
                                type="button"
                                title={t('console.dispatch.alert.muteHint')}
                                onClick={() => onMute(alert.mutes ?? [])}
                                className="cursor-pointer whitespace-nowrap text-[12px] font-semibold text-[var(--app-hint)] underline-offset-4 transition-colors hover:text-[var(--app-fg)] hover:underline"
                            >
                                {t('console.dispatch.alert.mute')}
                            </button>
                        ) : null}
                        <button
                            type="button"
                            onClick={() => onAct(alert)}
                            className="cursor-pointer whitespace-nowrap rounded-full border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-1 text-[12px] font-semibold text-[var(--app-fg)] transition-colors hover:border-[var(--app-fg)]"
                        >
                            {t(alert.action.labelKey)}
                        </button>
                    </span>
                </div>
            ))}
            {hidden.length > 0 ? (
                <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((value) => !value)}
                    className="block w-full cursor-pointer px-3.5 py-2 text-left text-[12.5px] font-semibold text-[var(--app-hint)] underline-offset-4 hover:text-[var(--app-fg)] hover:underline"
                >
                    {expanded
                        ? t('console.dispatch.alert.less')
                        : t('console.dispatch.alert.more', { count: hidden.length, kinds: [...new Set(hidden.map(label))].join(t('console.dispatch.alert.separator')) })}
                </button>
            ) : null}
        </div>
    )
}
