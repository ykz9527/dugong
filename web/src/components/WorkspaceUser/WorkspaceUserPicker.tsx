import { useState } from 'react'
import type { ApiClient } from '@/api/client'
import { useTranslation } from '@/lib/use-translation'
import { useOptionalAppContext } from '@/lib/app-context'
import { useMachines } from '@/hooks/queries/useMachines'
import { useActiveWorkspaceUser } from '@/hooks/queries/useWorkspaceUsers'
import { useSwitchWorkspaceUser } from '@/hooks/useWorkspaceUserScope'
import { WorkspaceUserDialog } from './WorkspaceUserDialog'

const MANAGE_VALUE = '__manage__'

/**
 * "Whose work am I looking at?" — admin perspective switcher.
 *
 * Non-admin members are locked to their own account on the server, so they see
 * their own name as a plain label instead of a perspective switcher or manage
 * entry. Admins retain full perspective switching and jump into Settings →
 * Users (or legacy workspace dialog when no personal auth session is active).
 */
export function WorkspaceUserPicker(props: {
    api: ApiClient | null
    hideWhenEmpty?: boolean
    className?: string
}) {
    const { t } = useTranslation()
    const appCtx = useOptionalAppContext()
    const authUser = appCtx?.authUser ?? null
    const isAdmin = appCtx ? appCtx.isAdmin : true
    const { activeId, activeUser, workspaceUsers } = useActiveWorkspaceUser(props.api)
    const { machines } = useMachines(apiOrNull(props.api, isAdmin), true)
    const switchUser = useSwitchWorkspaceUser()
    const [managing, setManaging] = useState(false)

    // Non-admin logged-in member: show identity label with a direct shortcut to edit own workspace paths.
    if (authUser && !isAdmin) {
        const displayName = activeUser?.name ?? authUser.name
        if (appCtx?.openAccountSettings) {
            return (
                <button
                    type="button"
                    onClick={appCtx.openAccountSettings}
                    title={t('settings.workspacePaths.openHint')}
                    className="inline-flex min-w-0 items-center gap-1.5 truncate text-[14px] font-medium text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
                >
                    <span className="truncate">{displayName}</span>
                    <span className="shrink-0 text-[11px] font-semibold underline decoration-[var(--app-rule)] underline-offset-2">
                        {t('settings.workspacePaths.shortcut')}
                    </span>
                </button>
            )
        }
        return (
            <span
                title={`@${authUser.username}`}
                className="truncate text-[14px] font-medium text-[var(--app-hint)]"
            >
                {displayName}
            </span>
        )
    }

    if (props.hideWhenEmpty && workspaceUsers.length === 0) {
        return null
    }

    const value = activeId && workspaceUsers.some((user) => user.id === activeId) ? activeId : ''

    return (
        <>
            <select
                aria-label={t('workspaceUser.filterLabel')}
                title={t('workspaceUser.filterLabel')}
                value={value}
                onChange={(event) => {
                    const next = event.target.value
                    if (next === MANAGE_VALUE) {
                        if (authUser && appCtx?.openUserManagement) {
                            appCtx.openUserManagement()
                        } else {
                            setManaging(true)
                        }
                        return
                    }
                    switchUser(next === '' ? null : next)
                }}
                className={props.className ?? 'rounded-none border-0 border-b border-[var(--app-rule)] bg-transparent py-1 text-[15px] text-[var(--app-fg)]'}
            >
                <option value="">{t('workspaceUser.everyone')}</option>
                {workspaceUsers.map((user) => (
                    <option key={user.id} value={user.id}>{user.name}</option>
                ))}
                <option value={MANAGE_VALUE}>{t('workspaceUser.manage')}</option>
            </select>

            {managing ? (
                <WorkspaceUserDialog
                    api={props.api}
                    machines={machines}
                    onClose={() => setManaging(false)}
                />
            ) : null}
        </>
    )
}

function apiOrNull(api: ApiClient | null, enabled: boolean): ApiClient | null {
    return enabled ? api : null
}
