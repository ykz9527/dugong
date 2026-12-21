import { Suspense, lazy, useState } from 'react'
import type { ApiClient } from '@/api/client'
import { useBugReportList } from '@/hooks/queries/useBugReports'
import {
    closeBugReportDetail,
    useBugReportDetailRequest,
    useBugReporterId,
    useBugReportRequest
} from '@/lib/bugReportOpener'

const BugReportDialog = lazy(() => import('./BugReportDialog').then((module) => ({ default: module.BugReportDialog })))
const BugReportDetailPanel = lazy(() => import('./BugReportDetailPanel').then((module) => ({ default: module.BugReportDetailPanel })))

/**
 * Loads the report form the first time someone opens it, then keeps it
 * mounted so a draft survives closing it. Also hosts the detail drawer when
 * opened from outside the sidebar (for example right after submitting a report).
 */
export function BugReportHost(props: { api: ApiClient | null }) {
    const request = useBugReportRequest()
    const detailRequest = useBugReportDetailRequest()
    const reporterId = useBugReporterId()
    const mine = useBugReportList(detailRequest ? props.api : null, reporterId, 'mine')
    const [wanted, setWanted] = useState(false)
    if (request && !wanted) setWanted(true)

    return (
        <>
            {wanted ? (
                <Suspense fallback={null}>
                    <BugReportDialog api={props.api} />
                </Suspense>
            ) : null}
            {detailRequest ? (
                <Suspense fallback={null}>
                    <BugReportDetailPanel
                        api={props.api}
                        reportId={detailRequest.reportId}
                        workspaceUserId={reporterId}
                        isAdmin={mine.data?.isAdmin === true}
                        onClose={closeBugReportDetail}
                    />
                </Suspense>
            ) : null}
        </>
    )
}
