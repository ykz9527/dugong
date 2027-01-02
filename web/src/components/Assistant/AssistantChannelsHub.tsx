import { useState } from 'react'
import {
    ASSISTANT_CHANNEL_ALL_PLATFORMS,
    type AssistantChannelAllPlatform
} from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { settingsPillClass } from '@/components/settings/SettingsPrimitives'
import { useAssistantChannelBindings } from '@/hooks/queries/useAssistantChannels'
import { useWeixinBinding } from '@/hooks/queries/useWeixin'
import { useTranslation } from '@/lib/use-translation'
import { AssistantChannelPlatformSection } from './AssistantChannelPlatformSection'
import { WeixinChannelSection } from './WeixinChannelSection'

export function AssistantChannelsHub(props: {
    api: ApiClient
    workspaceUserId: string
    workspaceUserName: string
    compact?: boolean
    initialPlatform?: AssistantChannelAllPlatform
    onOpenFullSettings?: () => void
}) {
    const { t } = useTranslation()
    const [platform, setPlatform] = useState<AssistantChannelAllPlatform>(props.initialPlatform ?? 'weixin')
    const { binding: weixinBinding } = useWeixinBinding(props.api, props.workspaceUserId)
    const { bindings, isLoading, error } = useAssistantChannelBindings(props.api, props.workspaceUserId)

    const getTone = (target: AssistantChannelAllPlatform): 'none' | 'ok' | 'attention' => {
        if (target === 'weixin') {
            if (!weixinBinding) return 'none'
            return weixinBinding.status === 'active' && weixinBinding.windowState === 'active'
                ? 'ok'
                : 'attention'
        }
        const match = bindings.find((b) => b.platform === target)
        if (!match) return 'none'
        return match.status === 'active' && match.windowState === 'active'
            ? 'ok'
            : 'attention'
    }

    const activeChannelBinding = platform === 'weixin'
        ? null
        : bindings.find((b) => b.platform === platform) ?? null

    return (
        <div className={props.compact ? 'flex flex-col gap-5' : 'flex flex-col gap-6'}>
            <div className="flex flex-wrap gap-2" role="tablist" aria-label={t('channels.title')}>
                {ASSISTANT_CHANNEL_ALL_PLATFORMS.map((item) => {
                    const selected = platform === item
                    const tone = getTone(item)
                    const dotClass = tone === 'attention'
                        ? 'bg-[var(--app-accent)]'
                        : tone === 'ok'
                            ? (selected ? 'bg-[var(--app-bg)]' : 'bg-[var(--app-fg)]')
                            : null
                    return (
                        <button
                            key={item}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            onClick={() => setPlatform(item)}
                            className={`inline-flex items-center gap-1.5 ${settingsPillClass(selected)}`}
                        >
                            {dotClass ? <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${dotClass}`} /> : null}
                            <span>{t(`channels.platform.${item}`)}</span>
                        </button>
                    )
                })}
            </div>

            {platform === 'weixin' ? (
                <WeixinChannelSection
                    api={props.api}
                    workspaceUserId={props.workspaceUserId}
                    workspaceUserName={props.workspaceUserName}
                    compact={props.compact}
                    onOpenFullSettings={props.onOpenFullSettings}
                />
            ) : (
                <AssistantChannelPlatformSection
                    api={props.api}
                    workspaceUserId={props.workspaceUserId}
                    workspaceUserName={props.workspaceUserName}
                    platform={platform}
                    binding={activeChannelBinding}
                    isLoading={isLoading}
                    loadError={error}
                    compact={props.compact}
                    onOpenFullSettings={props.onOpenFullSettings}
                />
            )}
        </div>
    )
}
