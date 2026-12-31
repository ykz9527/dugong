import { RpcHandlerManager } from "@/api/rpc/RpcHandlerManager";
import { logger } from "@/lib";
import type { SessionEndReason } from '@hapi/protocol';
import { RPC_METHODS, type KillSessionRequest } from '@hapi/protocol/rpcMethods';

interface KillSessionResponse {
    success: boolean;
    message: string;
}

/**
 * Callers can pass either a bare `cleanupAndExit` closure (legacy) or a
 * lifecycle object. Standard archive stamps `archiveReason = 'User terminated'`,
 * whereas `{ hibernate: true }` marks the exit as `'hibernated'` so the hub
 * and web UI preserve the session as transparently resumable.
 */
export interface KillSessionLifecycle {
    cleanupAndExit: () => Promise<void>;
    setArchiveReason?: (reason: string) => void;
    setSessionEndReason?: (reason: SessionEndReason) => void;
}

export function registerKillSessionHandler(
    rpcHandlerManager: RpcHandlerManager,
    lifecycleOrCleanup: KillSessionLifecycle | (() => Promise<void>)
) {
    const lifecycle: KillSessionLifecycle = typeof lifecycleOrCleanup === 'function'
        ? { cleanupAndExit: lifecycleOrCleanup }
        : lifecycleOrCleanup;

    rpcHandlerManager.registerHandler<KillSessionRequest | undefined, KillSessionResponse>(
        RPC_METHODS.KillSession,
        async (request) => {
            if (request?.hibernate === true) {
                logger.debug('Hibernate session request received');
                lifecycle.setSessionEndReason?.('hibernated');
                void lifecycle.cleanupAndExit();
                return {
                    success: true,
                    message: 'Hibernating dugong CLI process'
                };
            }

            logger.debug('Kill session request received');
            lifecycle.setArchiveReason?.('User terminated');

            // This will start the cleanup process
            void lifecycle.cleanupAndExit();

            // We should still be able to respond to the client, though they
            // should optimistically assume the session is dead.
            return {
                success: true,
                message: 'Killing dugong CLI process'
            };
        }
    );
}
