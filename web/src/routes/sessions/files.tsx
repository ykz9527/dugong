import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { computeDiffBreakdown, type DiffBreakdown } from '@hapi/protocol'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import type { FileSearchItem, GitFileStatus, GitStatusFiles } from '@/types/api'
import { DiffBreakdownSummary } from '@/components/DiffBreakdownSummary'
import { FileIcon } from '@/components/FileIcon'
import { DirectoryTree } from '@/components/SessionFiles/DirectoryTree'
import { SessionHeader } from '@/components/SessionHeader'
import { LoadingState } from '@/components/LoadingState'
import { useAppContext } from '@/lib/app-context'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { useGitStatusFiles } from '@/hooks/queries/useGitStatusFiles'
import { useSession } from '@/hooks/queries/useSession'
import { useSessionFileSearch } from '@/hooks/queries/useSessionFileSearch'
import {
    formatFileSearchError,
    formatGitStatusError,
    getDetachedBranchLabel,
    getProjectRootLabel,
} from '@/lib/files-i18n'
import { encodeBase64 } from '@/lib/utils'
import { queryKeys } from '@/lib/query-keys'
import { transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { formatFileMetadata } from '@/lib/file-metadata'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from '@/lib/use-translation'
import * as Popover from '@radix-ui/react-popover'
import { CheckIcon, CloseIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
    DEFAULT_DIRECTORY_SORT,
    type DirectorySort,
    type DirectorySortDirection,
    type DirectorySortField,
    sortFileSearchItems,
} from '@/lib/directory-sort'

function RefreshIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M21 12a9 9 0 1 1-3-6.7" />
            <polyline points="21 3 21 9 15 9" />
        </svg>
    )
}

function SortIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h13" /><path d="M3 12h9" /><path d="M3 18h5" />
            <path d="m17 15 3 3 3-3" /><path d="M20 18V6" />
        </svg>
    )
}

const DIRECTORY_SORT_STORAGE_KEY = 'hapi-directory-sort'

function readDirectorySort(): DirectorySort {
    try {
        const value = JSON.parse(localStorage.getItem(DIRECTORY_SORT_STORAGE_KEY) ?? '') as Partial<DirectorySort>
        if (['name', 'modified', 'size'].includes(value.field ?? '') && ['asc', 'desc'].includes(value.direction ?? '')) {
            return value as DirectorySort
        }
    } catch {
        // Use the default when storage is unavailable or invalid.
    }
    return DEFAULT_DIRECTORY_SORT
}

function DirectorySortMenu(props: { sort: DirectorySort; onChange: (sort: DirectorySort) => void; embedded?: boolean }) {
    const { t } = useTranslation()
    const fields: Array<{ value: DirectorySortField; label: string }> = [
        { value: 'name', label: t('files.sort.name') },
        { value: 'modified', label: t('files.sort.modified') },
        { value: 'size', label: t('files.sort.size') },
    ]
    const directions: Array<{ value: DirectorySortDirection; label: string }> = props.sort.field === 'name'
        ? [{ value: 'asc', label: t('files.sort.nameAsc') }, { value: 'desc', label: t('files.sort.nameDesc') }]
        : props.sort.field === 'modified'
            ? [{ value: 'asc', label: t('files.sort.oldest') }, { value: 'desc', label: t('files.sort.newest') }]
            : [{ value: 'asc', label: t('files.sort.smallest') }, { value: 'desc', label: t('files.sort.largest') }]
    const optionClass = 'pw-row-fill flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm'

    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    className={props.embedded
                        ? 'flex w-10 shrink-0 self-stretch items-center justify-center text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]'
                        : 'flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'}
                    title={t('files.sort.title')}
                    aria-label={t('files.sort.title')}
                >
                    <SortIcon />
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content side="bottom" align="end" sideOffset={6} collisionPadding={8} className="z-50 w-48 border border-[var(--app-rule)] bg-[var(--app-bg)] p-2">
                    <div className="pw-eyebrow px-2 pb-1 text-[var(--app-hint)]">{t('files.sort.by')}</div>
                    {fields.map((field) => (
                        <button key={field.value} type="button" className={optionClass} onClick={() => props.onChange({ field: field.value, direction: props.sort.direction })}>
                            <span className="flex h-4 w-4 items-center justify-center">{props.sort.field === field.value ? <CheckIcon className="h-3.5 w-3.5" /> : null}</span>
                            {field.label}
                        </button>
                    ))}
                    <div className="my-1 border-t border-[var(--app-border)]" />
                    {directions.map((direction) => (
                        <button key={direction.value} type="button" className={optionClass} onClick={() => props.onChange({ ...props.sort, direction: direction.value })}>
                            <span className="flex h-4 w-4 items-center justify-center">{props.sort.direction === direction.value ? <CheckIcon className="h-3.5 w-3.5" /> : null}</span>
                            {direction.label}
                        </button>
                    ))}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}

function SearchIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
    )
}

function GitBranchIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <line x1="6" y1="3" x2="6" y2="15" />
            <circle cx="6" cy="18" r="3" />
            <circle cx="18" cy="6" r="3" />
            <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
    )
}

function FolderIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
    )
}

function StatusBadge(props: { status: GitFileStatus['status'] }) {
    const { label, color } = useMemo(() => {
        switch (props.status) {
            case 'added':
                return { label: 'A', color: 'var(--app-git-staged-color)' }
            case 'deleted':
                return { label: 'D', color: 'var(--app-git-deleted-color)' }
            case 'renamed':
                return { label: 'R', color: 'var(--app-git-renamed-color)' }
            case 'untracked':
                return { label: '?', color: 'var(--app-git-untracked-color)' }
            case 'conflicted':
                return { label: 'U', color: 'var(--app-git-deleted-color)' }
            default:
                return { label: 'M', color: 'var(--app-git-unstaged-color)' }
        }
    }, [props.status])

    return (
        <span
            className="inline-flex w-4 items-center justify-center font-mono text-xs font-semibold"
            style={{ color }}
        >
            {label}
        </span>
    )
}

function LineChanges(props: { added: number; removed: number }) {
    if (!props.added && !props.removed) return null

    return (
        <span className="flex items-center gap-1 text-[11px] font-mono">
            {props.added ? (
                <span className="text-[var(--app-diff-added-text)]">+{props.added}</span>
            ) : null}
            {props.removed ? (
                <span className="text-[var(--app-diff-removed-text)]">-{props.removed}</span>
            ) : null}
        </span>
    )
}

function GitFileRow(props: {
    file: GitFileStatus
    onOpen: () => void
    showDivider: boolean
}) {
    const { t } = useTranslation()
    const subtitle = getProjectRootLabel(props.file.filePath, t)

    return (
        <button
            type="button"
            onClick={props.onOpen}
            className={`pw-row-fill flex w-full items-center gap-3 px-3 py-2.5 text-left ${props.showDivider ? 'border-b border-[var(--app-border)]' : ''}`}
        >
            <FileIcon fileName={props.file.fileName} size={22} />
            <div className="min-w-0 flex-1">
                <div className="truncate text-[15px]">{props.file.fileName}</div>
                <div className="truncate text-xs text-[var(--app-hint)]">{subtitle}</div>
            </div>
            <div className="flex items-center gap-2">
                <LineChanges added={props.file.linesAdded} removed={props.file.linesRemoved} />
                <StatusBadge status={props.file.status} />
            </div>
        </button>
    )
}

function SearchResultRow(props: {
    file: FileSearchItem
    onOpen: () => void
    showDivider: boolean
}) {
    const { locale } = useTranslation()
    const metadata = formatFileMetadata(props.file.size, props.file.modified, locale)
    const icon = props.file.fileType === 'file'
        ? <FileIcon fileName={props.file.fileName} size={22} />
        : <FolderIcon className="text-[var(--app-fg)]" />

    return (
        <button
            type="button"
            onClick={props.onOpen}
            className={`pw-row-fill flex w-full items-center gap-3 px-3 py-2.5 text-left ${props.showDivider ? 'border-b border-[var(--app-border)]' : ''}`}
        >
            {icon}
            <div className="min-w-0 flex-1">
                <div className="truncate text-[15px]">{props.file.fullPath}</div>
                {metadata ? <div className="text-xs text-[var(--app-hint)]">{metadata}</div> : null}
            </div>
        </button>
    )
}

function FileListSkeleton(props: { label: string; rows?: number }) {
    const titleWidths = ['w-1/3', 'w-1/2', 'w-2/3', 'w-2/5', 'w-3/5']
    const subtitleWidths = ['w-1/2', 'w-2/3', 'w-3/4', 'w-1/3']
    const rows = props.rows ?? 6

    return (
        <div className="px-3" role="status" aria-live="polite">
            <span className="sr-only">{props.label}</span>
            {Array.from({ length: rows }).map((_, index) => (
                <div key={`skeleton-row-${index}`} className="pw-ledger flex items-center gap-3 py-3" style={{ '--i': index } as CSSProperties}>
                    <div className="h-6 w-6 bg-[var(--app-subtle-bg)]" />
                    <div className="flex-1 space-y-2">
                        <div className={`h-3 ${titleWidths[index % titleWidths.length]} bg-[var(--app-subtle-bg)]`} />
                        <div className={`h-2 ${subtitleWidths[index % subtitleWidths.length]} bg-[var(--app-subtle-bg)]`} />
                    </div>
                </div>
            ))}
        </div>
    )
}

const SCROLL_KEY_PREFIX = 'hapi-dir-scroll-'

function computeGitStatusDiffBreakdown(gitStatus: GitStatusFiles | null): DiffBreakdown | null {
    if (!gitStatus) return null
    const byPath = new Map<string, { path: string; added: number; removed: number }>()
    for (const file of [...gitStatus.stagedFiles, ...gitStatus.unstagedFiles]) {
        const existing = byPath.get(file.fullPath)
        if (existing) {
            existing.added += file.linesAdded
            existing.removed += file.linesRemoved
        } else {
            byPath.set(file.fullPath, {
                path: file.fullPath,
                added: file.linesAdded,
                removed: file.linesRemoved
            })
        }
    }
    const summary = computeDiffBreakdown([...byPath.values()])
    return summary.total.added > 0 || summary.total.removed > 0 ? summary : null
}

export default function FilesPage() {
    const { api, titleSuggestionAvailable = false } = useAppContext()
    const { t, locale } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const goBack = useAppGoBack()
    const { sessionId } = useParams({ from: '/sessions/$sessionId/files' })
    const search = useSearch({ from: '/sessions/$sessionId/files' })
    const { session } = useSession(api, sessionId)
    const scrollRef = useRef<HTMLDivElement>(null)

    const routeTab: 'directories' | 'changes' = search.tab === 'changes' ? 'changes' : 'directories'
    const [activeTab, setActiveTab] = useState<'directories' | 'changes'>(routeTab)
    const [directorySort, setDirectorySort] = useState<DirectorySort>(readDirectorySort)
    const searchQuery = search.query ?? ''

    useEffect(() => {
        setActiveTab(routeTab)
    }, [routeTab])

    const setSearchQuery = useCallback((query: string) => {
        navigate({
            to: '/sessions/$sessionId/files',
            params: { sessionId },
            search: {
                ...(activeTab === 'changes' ? { tab: 'changes' as const } : {}),
                ...(query ? { query } : {}),
            },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [activeTab, navigate, sessionId])

    useEffect(() => {
        try {
            localStorage.setItem(DIRECTORY_SORT_STORAGE_KEY, JSON.stringify(directorySort))
        } catch {
            // Sorting still works when storage is unavailable.
        }
    }, [directorySort])

    useEffect(() => {
        const el = scrollRef.current
        if (!el) return
        const key = `${SCROLL_KEY_PREFIX}${sessionId}:${activeTab}`
        try {
            const saved = sessionStorage.getItem(key)
            if (saved !== null) el.scrollTop = Number(saved)
        } catch {
            // ignore
        }
        return () => {
            try {
                sessionStorage.setItem(key, String(el.scrollTop))
            } catch {
                // ignore
            }
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab, sessionId])

    const {
        status: gitStatus,
        error: gitError,
        isLoading: gitLoading,
        refetch: refetchGit
    } = useGitStatusFiles(api, sessionId)

    const shouldSearch = Boolean(searchQuery)

    const searchResults = useSessionFileSearch(api, sessionId, searchQuery, {
        enabled: shouldSearch
    })
    const sortedSearchResults = useMemo(
        () => sortFileSearchItems(searchResults.files, directorySort, locale),
        [directorySort, locale, searchResults.files]
    )

    const handleOpenFile = useCallback((path: string, staged?: boolean) => {
        const fileSearch = {
            path: encodeBase64(path),
            ...(staged !== undefined ? { staged } : {}),
            ...(activeTab === 'changes' ? { tab: 'changes' as const } : {}),
            ...(searchQuery ? { query: searchQuery } : {}),
        }
        navigate({
            to: '/sessions/$sessionId/file',
            params: { sessionId },
            search: fileSearch,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [activeTab, navigate, searchQuery, sessionId])

    const branchLabel = getDetachedBranchLabel(gitStatus?.branch, t)
    const diffBreakdown = useMemo(() => computeGitStatusDiffBreakdown(gitStatus), [gitStatus])
    const showGitErrorBanner = Boolean(gitError)
    const gitErrorMessage = useMemo(
        () => (gitError ? formatGitStatusError(gitError, t) : null),
        [gitError, t]
    )
    const searchErrorMessage = useMemo(
        () => (searchResults.error ? formatFileSearchError(searchResults.error, t) : null),
        [searchResults.error, t]
    )
    const rootLabel = useMemo(() => {
        const base = session?.metadata?.path ?? sessionId
        const parts = base.split(/[/\\]/).filter(Boolean)
        return parts.length ? parts[parts.length - 1] : base
    }, [session?.metadata?.path, sessionId])

    const handleRefresh = useCallback(() => {
        if (searchQuery) {
            void queryClient.invalidateQueries({
                queryKey: queryKeys.sessionFiles(sessionId, searchQuery)
            })
            return
        }

        if (activeTab === 'directories') {
            void queryClient.invalidateQueries({
                queryKey: ['session-directory', sessionId]
            })
            return
        }

        void refetchGit()
    }, [activeTab, queryClient, refetchGit, searchQuery, sessionId])

    const handleTabChange = useCallback((nextTab: 'directories' | 'changes') => {
        setActiveTab(nextTab)
        navigate({
            to: '/sessions/$sessionId/files',
            params: { sessionId },
            search: {
                ...(nextTab === 'changes' ? { tab: nextTab } : {}),
                ...(searchQuery ? { query: searchQuery } : {}),
            },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, searchQuery, sessionId])

    const handleToggleFiles = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionId])

    const handleToggleOutline = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            search: { outline: true },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionId])

    if (!session) {
        return (
            <div className="flex flex-1 items-center justify-center p-4">
                <LoadingState label={t('loading.files')} className="text-sm" />
            </div>
        )
    }

    return (
        <div className="flex h-full min-h-0 flex-col">
            <SessionHeader
                session={session}
                onBack={goBack}
                onToggleFiles={session.metadata?.path ? handleToggleFiles : undefined}
                filesActive={true}
                onToggleOutline={handleToggleOutline}
                outlineActive={false}
                api={api}
                titleSuggestionAvailable={titleSuggestionAvailable}
                onSessionDeleted={goBack}
                onSessionReopened={async (newSessionId) => {
                    await transferComposerDraftThenNavigate(
                        session.id,
                        newSessionId,
                        () => navigate({
                            to: '/sessions/$sessionId/files',
                            params: { sessionId: newSessionId },
                            replace: true,
                            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                        }),
                    )
                }}
                onSessionHandedOff={async (newSessionId) => {
                    await navigate({
                        to: '/sessions/$sessionId',
                        params: { sessionId: newSessionId },
                        ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                    })
                }}
            />

            <div className="bg-[var(--app-bg)]">
                <div className="mx-auto flex w-full max-w-content items-center gap-3 px-3 pb-2 pt-3">
                    <div className="relative min-w-0 flex-1">
                        <SearchIcon className="pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 text-[var(--app-hint)]" />
                        <input
                            value={searchQuery}
                            onChange={(event) => setSearchQuery(event.target.value)}
                            placeholder={t('files.page.searchPlaceholder')}
                            className="h-10 w-full border-0 border-b border-[var(--app-rule)] bg-transparent py-2 pl-7 pr-20 text-[15px] text-[var(--app-fg)] outline-none transition-colors duration-300 placeholder:text-[var(--app-hint)] focus:border-[var(--app-accent)] focus-visible:outline-none"
                            autoCapitalize="none"
                            autoCorrect="off"
                        />
                        {searchQuery ? (
                            <button
                                type="button"
                                onClick={() => setSearchQuery('')}
                                className="absolute inset-y-0 right-10 flex items-center p-0.5 text-[var(--app-hint)] hover:text-[var(--app-fg)]"
                                title={t('sessions.search.clear')}
                                aria-label={t('sessions.search.clear')}
                            >
                                <CloseIcon className="h-3.5 w-3.5" />
                            </button>
                        ) : null}
                        {activeTab === 'directories' || searchQuery ? (
                            <div className="absolute inset-y-0 right-0 flex items-stretch">
                                <DirectorySortMenu sort={directorySort} onChange={setDirectorySort} embedded />
                            </div>
                        ) : null}
                    </div>
                    <Button
                        variant="outline"
                        type="button"
                        onClick={handleRefresh}
                        className="h-9 w-9 shrink-0 px-0"
                        title={t('files.page.refreshFilesystem')}
                        aria-label={t('files.page.refreshFilesystem')}
                    >
                        <RefreshIcon />
                    </Button>
                </div>
            </div>

            <div className="bg-[var(--app-bg)] border-b border-[var(--app-border)]" role="tablist">
                <div className="mx-auto w-full max-w-content grid grid-cols-2">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'directories'}
                        onClick={() => handleTabChange('directories')}
                        className={`py-3 text-center text-[15px] transition-colors duration-300 hover:text-[var(--app-fg)] ${activeTab === 'directories' ? 'font-medium text-[var(--app-fg)]' : 'text-[var(--app-hint)]'}`}
                    >
                        <span className={`border-b-2 pb-1 transition-colors duration-300 ${activeTab === 'directories' ? 'border-[var(--app-fg)]' : 'border-transparent'}`}>
                            {t('files.tab.directories')}
                        </span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'changes'}
                        onClick={() => handleTabChange('changes')}
                        className={`py-3 text-center text-[15px] transition-colors duration-300 hover:text-[var(--app-fg)] ${activeTab === 'changes' ? 'font-medium text-[var(--app-fg)]' : 'text-[var(--app-hint)]'}`}
                    >
                        <span className={`border-b-2 pb-1 transition-colors duration-300 ${activeTab === 'changes' ? 'border-[var(--app-fg)]' : 'border-transparent'}`}>
                            {t('files.tab.changes')}
                        </span>
                    </button>
                </div>
            </div>

            {!gitLoading && gitStatus && !searchQuery && activeTab === 'changes' ? (
                <div className="bg-[var(--app-bg)]">
                    <div className="mx-auto w-full max-w-content px-3 py-2 border-b border-[var(--app-border)]">
                        <div className="flex items-center gap-2 text-sm">
                            <GitBranchIcon className="text-[var(--app-hint)]" />
                            <span className="font-semibold">{branchLabel}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-hint)]">
                            <span>
                                {t('files.branch.summary', {
                                    staged: gitStatus.totalStaged,
                                    unstaged: gitStatus.totalUnstaged,
                                })}
                            </span>
                            {diffBreakdown ? (
                                <>
                                    <span aria-hidden="true">·</span>
                                    <DiffBreakdownSummary breakdown={diffBreakdown} />
                                </>
                            ) : null}
                        </div>
                    </div>
                </div>
            ) : null}

            <div
                ref={scrollRef}
                data-hapi-session-files-scroll="true"
                className="app-scroll-y flex-1 min-h-0"
            >
                <div className="mx-auto w-full max-w-content">
                    {showGitErrorBanner && activeTab === 'changes' ? (
                        <div className="border-b border-[var(--app-border)] px-3 py-2 text-[13px] text-[var(--app-badge-warning-text)]">
                            {gitErrorMessage}
                        </div>
                    ) : null}
                    {shouldSearch ? (
                        searchResults.isLoading ? (
                            <FileListSkeleton label={t('loading.files')} />
                        ) : searchResults.error ? (
                            <div className="p-6 text-sm text-[var(--app-hint)]">{searchErrorMessage}</div>
                        ) : searchResults.files.length === 0 ? (
                            <div className="p-6 text-sm text-[var(--app-hint)]">
                                {t('files.search.empty')}
                            </div>
                        ) : (
                            <div className="border-t border-[var(--app-border)]">
                                {sortedSearchResults.map((file, index) => (
                                    <SearchResultRow
                                        key={file.fullPath}
                                        file={file}
                                        onOpen={() => handleOpenFile(file.fullPath)}
                                        showDivider={index < sortedSearchResults.length - 1}
                                    />
                                ))}
                            </div>
                        )
                    ) : activeTab === 'directories' ? (
                        <DirectoryTree
                            key={sessionId}
                            api={api}
                            sessionId={sessionId}
                            rootLabel={rootLabel}
                            onOpenFile={(path) => handleOpenFile(path)}
                            sort={directorySort}
                        />
                    ) : gitLoading ? (
                        <FileListSkeleton label={t('loading.git')} />
                    ) : (
                        <div>
                            {gitStatus?.stagedFiles.length ? (
                                <div>
                                    <div className="pw-eyebrow border-b border-[var(--app-border)] px-3 pb-2 pt-5 text-[var(--app-hint)]">
                                        {t('files.changes.section.staged', { n: gitStatus.stagedFiles.length })}
                                    </div>
                                    {gitStatus.stagedFiles.map((file, index) => (
                                        <GitFileRow
                                            key={`staged-${file.fullPath}-${index}`}
                                            file={file}
                                            onOpen={() => handleOpenFile(file.fullPath, file.isStaged)}
                                            showDivider={index < gitStatus.stagedFiles.length - 1 || gitStatus.unstagedFiles.length > 0}
                                        />
                                    ))}
                                </div>
                            ) : null}

                            {gitStatus?.unstagedFiles.length ? (
                                <div>
                                    <div className="pw-eyebrow border-b border-[var(--app-border)] px-3 pb-2 pt-5 text-[var(--app-hint)]">
                                        {t('files.changes.section.unstaged', { n: gitStatus.unstagedFiles.length })}
                                    </div>
                                    {gitStatus.unstagedFiles.map((file, index) => (
                                        <GitFileRow
                                            key={`unstaged-${file.fullPath}-${index}`}
                                            file={file}
                                            onOpen={() => handleOpenFile(file.fullPath, file.isStaged)}
                                            showDivider={index < gitStatus.unstagedFiles.length - 1}
                                        />
                                    ))}
                                </div>
                            ) : null}

                            {!gitStatus ? (
                                <div className="p-6 text-sm text-[var(--app-hint)]">
                                    {t('files.changes.empty.unavailable')}
                                </div>
                            ) : null}

                            {gitStatus && gitStatus.stagedFiles.length === 0 && gitStatus.unstagedFiles.length === 0 ? (
                                <div className="p-6 text-sm text-[var(--app-hint)]">
                                    {t('files.changes.empty.none')}
                                </div>
                            ) : null}
                        </div>
                    )}
                </div>
            </div>
        </div>
    )
}
