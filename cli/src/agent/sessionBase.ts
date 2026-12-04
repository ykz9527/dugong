import { ApiClient, ApiSessionClient } from '@/lib';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import type {
    Metadata,
    SessionCollaborationMode,
    SessionEffort,
    SessionModel,
    SessionModelReasoningEffort,
    SessionPermissionMode
} from '@/api/types';
import { logger } from '@/ui/logger';
import { SessionProgressReporter } from './sessionProgress';

export type AgentSessionBaseOptions<Mode> = {
    api: ApiClient;
    client: ApiSessionClient;
    path: string;
    logPath: string;
    sessionId: string | null;
    messageQueue: MessageQueue2<Mode>;
    onModeChange: (mode: 'local' | 'remote') => void;
    mode?: 'local' | 'remote';
    sessionLabel: string;
    sessionIdLabel: string;
    applySessionIdToMetadata: (metadata: Metadata, sessionId: string, extras?: Partial<Metadata>) => Metadata;
    permissionMode?: SessionPermissionMode;
    model?: SessionModel;
    modelReasoningEffort?: SessionModelReasoningEffort;
    effort?: SessionEffort;
    serviceTier?: string | null;
    collaborationMode?: SessionCollaborationMode;
    acknowledgeMessagesOnDequeue?: boolean;
};

export class AgentSessionBase<Mode> {
    readonly path: string;
    readonly logPath: string;
    readonly api: ApiClient;
    readonly client: ApiSessionClient;
    readonly queue: MessageQueue2<Mode>;
    protected readonly _onModeChange: (mode: 'local' | 'remote') => void;

    sessionId: string | null;
    mode: 'local' | 'remote' = 'local';
    thinking: boolean = false;
    /** What the agent is producing in the running turn; launchers feed it. */
    readonly progress: SessionProgressReporter;

    private sessionFoundCallbacks: ((sessionId: string) => void)[] = [];
    private readonly applySessionIdToMetadata: (metadata: Metadata, sessionId: string, extras?: Partial<Metadata>) => Metadata;
    private readonly sessionLabel: string;
    private readonly sessionIdLabel: string;
    private keepAliveInterval: NodeJS.Timeout | null = null;
    protected permissionMode?: SessionPermissionMode;
    /**
     * What the agent process is actually running under, as opposed to what the
     * operator has selected (`permissionMode`). The two differ whenever a mode
     * that only binds at process start is picked mid-turn. `null` means no
     * agent process is up; `undefined` means this agent does not report it.
     */
    protected activePermissionMode?: SessionPermissionMode | null;
    protected model?: SessionModel;
    protected modelReasoningEffort?: SessionModelReasoningEffort;
    protected effort?: SessionEffort;
    protected serviceTier?: string | null;
    protected collaborationMode?: SessionCollaborationMode;

    constructor(opts: AgentSessionBaseOptions<Mode>) {
        this.path = opts.path;
        this.api = opts.api;
        this.client = opts.client;
        this.logPath = opts.logPath;
        this.sessionId = opts.sessionId;
        this.queue = opts.messageQueue;
        this._onModeChange = opts.onModeChange;
        this.applySessionIdToMetadata = opts.applySessionIdToMetadata;
        this.sessionLabel = opts.sessionLabel;
        this.sessionIdLabel = opts.sessionIdLabel;
        this.mode = opts.mode ?? 'local';
        this.permissionMode = opts.permissionMode;
        this.model = opts.model;
        this.modelReasoningEffort = opts.modelReasoningEffort;
        this.effort = opts.effort;
        this.serviceTier = opts.serviceTier;
        this.collaborationMode = opts.collaborationMode;

        this.progress = new SessionProgressReporter((report) => this.client.sendSessionProgress(report));

        this.queue.onBatchConsumed = opts.acknowledgeMessagesOnDequeue === false
            ? null
            : (localIds) => this.client.emitMessagesConsumed(localIds);

        this.client.keepAlive(this.thinking, this.mode, this.getKeepAliveRuntime());
        this.keepAliveInterval = setInterval(() => {
            this.client.keepAlive(this.thinking, this.mode, this.getKeepAliveRuntime());
        }, 2000);

    }

    onThinkingChange = (thinking: boolean) => {
        const wasThinking = this.thinking;
        this.thinking = thinking;
        this.client.keepAlive(thinking, this.mode, this.getKeepAliveRuntime());
        if (thinking && !wasThinking) {
            this.progress.beginTurn();
        } else if (!thinking && wasThinking) {
            this.progress.endTurn();
        }
    };

    pushKeepAlive = () => {
        this.client.keepAlive(this.thinking, this.mode, this.getKeepAliveRuntime());
    };

    onModeChange = (mode: 'local' | 'remote') => {
        this.mode = mode;
        this.client.keepAlive(this.thinking, mode, this.getKeepAliveRuntime());
        const permissionLabel = this.permissionMode ?? 'unset';
        const modelLabel = this.model === undefined ? 'unset' : (this.model ?? 'auto');
        const modelReasoningEffortLabel = this.modelReasoningEffort === undefined ? 'unset' : (this.modelReasoningEffort ?? 'default');
        const effortLabel = this.effort === undefined ? 'unset' : (this.effort ?? 'auto');
        const collaborationLabel = this.collaborationMode ?? 'unset';
        logger.debug(
            `[${this.sessionLabel}] Mode switched to ${mode} ` +
            `(permissionMode=${permissionLabel}, model=${modelLabel}, modelReasoningEffort=${modelReasoningEffortLabel}, effort=${effortLabel}, collaborationMode=${collaborationLabel})`
        );
        this._onModeChange(mode);
    };

    onSessionFound = (sessionId: string, extras?: Partial<Metadata>) => {
        this.sessionId = sessionId;
        this.client.updateMetadata((metadata) => this.applySessionIdToMetadata(metadata, sessionId, extras));
        logger.debug(`[${this.sessionLabel}] ${this.sessionIdLabel} session ID ${sessionId} added to metadata`);

        for (const callback of this.sessionFoundCallbacks) {
            callback(sessionId);
        }
    };

    addSessionFoundCallback = (callback: (sessionId: string) => void): void => {
        this.sessionFoundCallbacks.push(callback);
    };

    removeSessionFoundCallback = (callback: (sessionId: string) => void): void => {
        const index = this.sessionFoundCallbacks.indexOf(callback);
        if (index !== -1) {
            this.sessionFoundCallbacks.splice(index, 1);
        }
    };

    stopKeepAlive = (): void => {
        this.progress.endTurn();
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval);
            this.keepAliveInterval = null;
        }
    };

    private _killHandler: (() => void | Promise<void>) | null = null;

    // Graceful-shutdown hook shared by all flavors. The active launcher
    // registers a teardown handler (e.g. abort the PTY) via setKillHandler; the
    // runner lifecycle's onBeforeClose calls kill() before process.exit so the
    // resource is released through the normal finally path rather than relying on
    // last-resort reapers. No-op when no handler is registered (e.g. local mode).
    // Async: teardown that must complete before the process exits (e.g. waiting
    // for process-tree termination) awaits it.
    setKillHandler = (handler: () => void | Promise<void>): void => {
        this._killHandler = handler;
    };

    kill = async (): Promise<void> => {
        await this._killHandler?.();
    };

    protected getKeepAliveRuntime():
        {
            permissionMode?: SessionPermissionMode
            activePermissionMode?: SessionPermissionMode | null
            model?: SessionModel
            modelReasoningEffort?: SessionModelReasoningEffort
            effort?: SessionEffort
            serviceTier?: string | null
            collaborationMode?: SessionCollaborationMode
        } | undefined {
        if (
            this.permissionMode === undefined
            && this.activePermissionMode === undefined
            && this.model === undefined
            && this.modelReasoningEffort === undefined
            && this.effort === undefined
            && this.serviceTier === undefined
            && this.collaborationMode === undefined
        ) {
            return undefined;
        }
        return {
            permissionMode: this.permissionMode,
            activePermissionMode: this.activePermissionMode,
            model: this.model,
            modelReasoningEffort: this.modelReasoningEffort,
            effort: this.effort,
            serviceTier: this.serviceTier,
            collaborationMode: this.collaborationMode
        };
    }

    getPermissionMode(): SessionPermissionMode | undefined {
        return this.permissionMode;
    }

    /**
     * Record the mode an agent process was just started with, or `null` when it
     * exits. Only agents whose modes are enforced by the process itself need to
     * call this; the rest leave it unset and the hub reports nothing.
     */
    setActivePermissionMode(mode: SessionPermissionMode | null): void {
        this.activePermissionMode = mode;
    }

    getActivePermissionMode(): SessionPermissionMode | null | undefined {
        return this.activePermissionMode;
    }

    getModel(): SessionModel | undefined {
        return this.model;
    }

    getModelReasoningEffort(): SessionModelReasoningEffort | undefined {
        return this.modelReasoningEffort;
    }

    getEffort(): SessionEffort | undefined {
        return this.effort;
    }

    getServiceTier(): string | null | undefined {
        return this.serviceTier;
    }

    setServiceTier(serviceTier: string | null): void {
        this.serviceTier = serviceTier;
    }

    getCollaborationMode(): SessionCollaborationMode | undefined {
        return this.collaborationMode;
    }
}
