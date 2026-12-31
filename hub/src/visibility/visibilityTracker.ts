export type VisibilityState = 'visible' | 'hidden'

export class VisibilityTracker {
    private readonly visibleConnections = new Map<string, Set<string>>()
    private readonly subscriptionToNamespace = new Map<string, string>()
    private readonly visibilityListeners = new Set<(subscriptionId: string, state: VisibilityState) => void>()

    onVisibilityChange(listener: (subscriptionId: string, state: VisibilityState) => void): () => void {
        this.visibilityListeners.add(listener)
        return () => {
            this.visibilityListeners.delete(listener)
        }
    }

    registerConnection(subscriptionId: string, namespace: string, state: VisibilityState): void {
        this.removeConnection(subscriptionId)
        this.subscriptionToNamespace.set(subscriptionId, namespace)
        if (state === 'visible') {
            this.addVisibleConnection(namespace, subscriptionId)
        }
    }

    setVisibility(subscriptionId: string, namespace: string, state: VisibilityState): boolean {
        const trackedNamespace = this.subscriptionToNamespace.get(subscriptionId)
        if (!trackedNamespace || trackedNamespace !== namespace) {
            return false
        }

        const wasVisible = this.isVisibleConnection(subscriptionId)
        if (state === 'visible') {
            this.addVisibleConnection(trackedNamespace, subscriptionId)
        } else {
            this.removeVisibleConnection(trackedNamespace, subscriptionId)
        }

        if (wasVisible !== (state === 'visible')) {
            for (const listener of this.visibilityListeners) {
                listener(subscriptionId, state)
            }
        }
        return true
    }

    removeConnection(subscriptionId: string): void {
        const namespace = this.subscriptionToNamespace.get(subscriptionId)
        if (!namespace) {
            return
        }

        this.subscriptionToNamespace.delete(subscriptionId)
        this.removeVisibleConnection(namespace, subscriptionId)
    }

    hasVisibleConnection(namespace: string): boolean {
        const visible = this.visibleConnections.get(namespace)
        return Boolean(visible && visible.size > 0)
    }

    isVisibleConnection(subscriptionId: string): boolean {
        const namespace = this.subscriptionToNamespace.get(subscriptionId)
        if (!namespace) {
            return false
        }
        const visible = this.visibleConnections.get(namespace)
        return Boolean(visible && visible.has(subscriptionId))
    }

    private addVisibleConnection(namespace: string, subscriptionId: string): void {
        const existing = this.visibleConnections.get(namespace)
        if (existing) {
            existing.add(subscriptionId)
            return
        }

        this.visibleConnections.set(namespace, new Set([subscriptionId]))
    }

    private removeVisibleConnection(namespace: string, subscriptionId: string): void {
        const existing = this.visibleConnections.get(namespace)
        if (!existing) {
            return
        }

        existing.delete(subscriptionId)
        if (existing.size === 0) {
            this.visibleConnections.delete(namespace)
        }
    }
}
