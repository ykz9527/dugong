import type { Database } from 'bun:sqlite'
import type {
    WorkGraphEvent,
    WorkGraphEventCreate,
    WorkGraphEventLink,
    WorkGraphEventLinkCreate
} from '@hapi/protocol'
import {
    countRecentWorkGraphEventsByDedupePrefix,
    getWorkGraphEventByNamespace,
    hasRecentWorkGraphDedupeKey,
    insertWorkGraphEvent,
    insertWorkGraphEventLink,
    listRecentWorkGraphEvents,
    listWorkGraphEventLinksForEvent,
    listWorkGraphEventsByRelatedSession,
    listWorkGraphEventsByTagSince,
    listWorkGraphWorkAdsByRelatedSession,
    reassignWorkGraphNotifySession,
    type InsertWorkGraphEventResult,
    type ListRecentWorkGraphEventsOptions
} from './workGraph'

export class WorkGraphStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    insertEvent(
        namespace: string,
        input: WorkGraphEventCreate,
        options?: { id?: string; ts?: number }
    ): InsertWorkGraphEventResult {
        return insertWorkGraphEvent(this.db, namespace, input, options)
    }

    getEvent(eventId: string, namespace: string): WorkGraphEvent | null {
        return getWorkGraphEventByNamespace(this.db, eventId, namespace)
    }

    listByRelatedSession(
        namespace: string,
        relatedSessionId: string,
        options?: { limit?: number }
    ): WorkGraphEvent[] {
        return listWorkGraphEventsByRelatedSession(this.db, namespace, relatedSessionId, options)
    }

    listWorkAdsByRelatedSession(namespace: string, relatedSessionId: string): WorkGraphEvent[] {
        return listWorkGraphWorkAdsByRelatedSession(this.db, namespace, relatedSessionId)
    }

    listRecentEvents(
        namespace: string,
        options?: ListRecentWorkGraphEventsOptions
    ): WorkGraphEvent[] {
        return listRecentWorkGraphEvents(this.db, namespace, options)
    }

    hasRecentDedupeKey(namespace: string, dedupeKey: string, sinceTs: number): boolean {
        return hasRecentWorkGraphDedupeKey(this.db, namespace, dedupeKey, sinceTs)
    }

    countRecentByDedupePrefix(
        namespace: string,
        dedupePrefix: string,
        sinceTs: number,
        options?: { tag?: string; excludeExpired?: boolean; now?: number }
    ): number {
        return countRecentWorkGraphEventsByDedupePrefix(this.db, namespace, dedupePrefix, sinceTs, options)
    }

    listByTagSince(
        namespace: string,
        tag: string,
        sinceTs: number,
        options?: Omit<ListRecentWorkGraphEventsOptions, 'tag' | 'sinceTs'>
    ): WorkGraphEvent[] {
        return listWorkGraphEventsByTagSince(this.db, namespace, tag, sinceTs, options)
    }

    reassignNotifySession(namespace: string, oldSessionId: string, newSessionId: string): number {
        return reassignWorkGraphNotifySession(this.db, namespace, oldSessionId, newSessionId)
    }

    insertLink(namespace: string, input: WorkGraphEventLinkCreate): WorkGraphEventLink {
        return insertWorkGraphEventLink(this.db, namespace, input)
    }

    listLinksForEvent(namespace: string, eventId: string): WorkGraphEventLink[] {
        return listWorkGraphEventLinksForEvent(this.db, namespace, eventId)
    }
}
