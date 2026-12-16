import { Suspense, lazy, useState } from 'react'
import type { ApiClient } from '@/api/client'
import { useBugReportRequest } from '@/lib/bugReportOpener'

const BugReportDialog = lazy(() => import('./BugReportDialog').then((module) => ({ default: module.BugReportDialog })))

/**
 * Loads the report form the first time someone opens it, then keeps it
 * mounted so a draft survives closing it.
 */
export function BugReportHost(props: { api: ApiClient | null }) {
    const request = useBugReportRequest()
    const [wanted, setWanted] = useState(false)
    if (request && !wanted) setWanted(true)
    if (!wanted) return null
    return (
        <Suspense fallback={null}>
            <BugReportDialog api={props.api} />
        </Suspense>
    )
}
