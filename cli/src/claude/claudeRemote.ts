import { EnhancedMode, PermissionMode } from "./loop";
import { query, type QueryOptions as Options, type SDKMessage, type SDKSystemMessage, AbortError, SDKUserMessage } from '@/claude/sdk'
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { join } from 'node:path';
import { parseSpecialCommand } from "@/parsers/specialCommands";
import { logger } from "@/lib";
import { PushableAsyncIterable } from "@/utils/PushableAsyncIterable";
import { getProjectPath } from "./utils/path";
import { awaitFileExist } from "@/modules/watcher/awaitFileExist";
import { getSystemPrompt } from "./utils/systemPrompt";
import type { PermissionResult, SpawnWrapper } from "./sdk/types";
import { getHapiBlobsDir } from "@/constants/uploadPaths";
import { getAssistantRole } from './assistantRole';
import { getDefaultClaudeCodePath } from "./sdk/utils";
import { filterCatalogAffectingClaudeArgs } from "./sdk/metadataExtractor";

// acceptEdits/bypassPermissions are emulated in canCallTool so they can change
// mid-session. Launching Claude natively in them skips canCallTool, so a later
// downgrade (e.g. Yolo -> Default) would never take effect.
function nativePermissionMode(mode: PermissionMode): PermissionMode {
    return mode === 'acceptEdits' || mode === 'bypassPermissions' ? 'default' : mode;
}

export async function claudeRemote(opts: {

    // Fixed parameters
    sessionId: string | null,
    path: string,
    mcpServers?: Record<string, any>,
    claudeEnvVars?: Record<string, string>,
    claudeArgs?: string[],
    allowedTools: string[],
    hookSettingsPath: string,
    /** Set for bugfix sessions: runs Claude Code inside the sandbox. */
    wrapSpawn?: SpawnWrapper,
    signal?: AbortSignal,
    canCallTool: (toolName: string, input: unknown, mode: EnhancedMode, options: { signal: AbortSignal }) => Promise<PermissionResult>,
    /** Session modes used to spawn Claude before the first fork child prompt. */
    bootstrapMode?: EnhancedMode,

    // Dynamic parameters
    nextMessage: () => Promise<{ message: string, mode: EnhancedMode } | null>,
    onReady: (completionEvent?: string) => void | Promise<void>,
    isAborted: (toolCallId: string) => boolean,

    // Callbacks
    onSessionFound: (id: string, extras?: { forkedFrom?: string }) => void,
    onThinkingChange?: (thinking: boolean) => void,
    onMessage: (message: SDKMessage) => void,
    /**
     * Every message, for the turn progress signal. Setting it also turns on
     * partial messages; those deltas go only here, never to `onMessage`.
     */
    onProgressMessage?: (message: SDKMessage) => void,
    onAccountIdentity?: (accountIdentity: string | null) => void,
    onFirstResult?: (initialMessage: string) => void,
    onCompletionEvent?: (message: string) => void,
    onSessionReset?: () => void
}) {
    const debugPrefix = '[claudeRemote][async-debug]';

    // Check if session is valid
    let startFrom = opts.sessionId;
    if (opts.sessionId && !claudeCheckSession(opts.sessionId, opts.path)) {
        startFrom = null;
    }
    
    // Extract --resume from claudeArgs if present (for first spawn)
    if (!startFrom && opts.claudeArgs) {
        for (let i = 0; i < opts.claudeArgs.length; i++) {
            if (opts.claudeArgs[i] === '--resume') {
                // Check if next arg exists and looks like a session ID
                if (i + 1 < opts.claudeArgs.length) {
                    const nextArg = opts.claudeArgs[i + 1];
                    // If next arg doesn't start with dash and contains dashes, it's likely a UUID
                    if (!nextArg.startsWith('-') && nextArg.includes('-')) {
                        // A transcript lost on disk (moved cwd, cleaned ~/.claude) would make
                        // Claude fail "No conversation found" on every launch; start fresh.
                        if (claudeCheckSession(nextArg, opts.path)) {
                            startFrom = nextArg;
                            logger.debug(`[claudeRemote] Found --resume with session ID: ${startFrom}`);
                        } else {
                            logger.debug(`[claudeRemote] --resume ${nextArg} has no transcript in ${opts.path}; starting fresh`);
                        }
                        break;
                    } else {
                        // Just --resume without UUID - SDK doesn't support this
                        logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                        break;
                    }
                } else {
                    // --resume at end of args - SDK doesn't support this
                    logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                    break;
                }
            }
        }
    }

    // Set environment variables for Claude Code SDK
    if (opts.claudeEnvVars) {
        Object.entries(opts.claudeEnvVars).forEach(([key, value]) => {
            process.env[key] = value;
        });
    }
    process.env.DISABLE_AUTOUPDATER = '1';

    // Message-level Fork current passes `--fork-session` via claudeArgs from the runner.
    const forkSession = Boolean(opts.claudeArgs?.includes('--fork-session'));
    if (forkSession) {
        logger.debug(`[claudeRemote] --fork-session requested via claudeArgs`);
    }
    const forkedFrom = forkSession ? startFrom : null;

    // Mode starts from the persisted session for fork bootstrap; updated when
    // the first child prompt arrives. plan/auto must be present at process start.
    const bootstrapMode: EnhancedMode = opts.bootstrapMode ?? { permissionMode: 'default' };
    let mode: EnhancedMode = bootstrapMode;
    let initial: { message: string; mode: EnhancedMode } | null = null;
    let specialCommand: ReturnType<typeof parseSpecialCommand> = { type: null };
    // Claude reports the /compact outcome on a `system`/`status` message that
    // arrives before the `result` message. Hold it here so the completion event
    // can report what actually happened. Stays null unless a failure is
    // reported, so an unseen or successful status keeps the success path.
    let isCompactCommand = false;
    let compactFailure: string | null = null;
    let awaitingForkInit = forkSession;

    const messages = new PushableAsyncIterable<SDKUserMessage>();

    const applyInitialTurn = async (): Promise<{ message: string; mode: EnhancedMode } | null> => {
        let next: { message: string; mode: EnhancedMode } | null;
        try {
            next = await opts.nextMessage();
        } catch (e) {
            if (e instanceof AbortError) {
                logger.debug(`[claudeRemote] Aborted during initial message`);
                messages.end();
                return null;
            }
            throw e;
        }
        if (!next) {
            logger.debug(`${debugPrefix} initial nextMessage returned null; exiting`);
            messages.end();
            return null;
        }
        logger.debug(`${debugPrefix} initial message acquired`);

        specialCommand = parseSpecialCommand(next.message);
        if (specialCommand.type === 'clear') {
            if (opts.onCompletionEvent) {
                opts.onCompletionEvent('Context was reset');
            }
            if (opts.onSessionReset) {
                opts.onSessionReset();
            }
            messages.end();
            return null;
        }
        if (specialCommand.type === 'compact') {
            logger.debug('[claudeRemote] /compact command detected - will process as normal but with compaction behavior');
            isCompactCommand = true;
            if (opts.onCompletionEvent) {
                opts.onCompletionEvent('Compaction started');
            }
        }

        mode = next.mode;
        messages.push({
            type: 'user',
            message: {
                role: 'user',
                content: next.message,
            },
        });
        return next;
    };

    // Prepare SDK options. For --fork-session, start query() before waiting for the
    // first child prompt so the native fork materializes at the clicked source state.
    const hapiSystemPrompt = getSystemPrompt();
    const sdkOptions: Options = {
        additionalArgs: filterCatalogAffectingClaudeArgs(opts.claudeArgs),
        cwd: opts.path,
        resume: startFrom ?? undefined,
        forkSession,
        mcpServers: opts.mcpServers,
        permissionMode: nativePermissionMode(bootstrapMode.permissionMode),
        model: bootstrapMode.model,
        effort: bootstrapMode.effort,
        fallbackModel: bootstrapMode.fallbackModel,
        customSystemPrompt: bootstrapMode.customSystemPrompt
            ? bootstrapMode.customSystemPrompt + '\n\n' + hapiSystemPrompt
            : undefined,
        appendSystemPrompt: bootstrapMode.appendSystemPrompt
            ? bootstrapMode.appendSystemPrompt + '\n\n' + hapiSystemPrompt
            : hapiSystemPrompt,
        allowedTools: bootstrapMode.allowedTools
            ? bootstrapMode.allowedTools.concat(opts.allowedTools)
            : opts.allowedTools,
        disallowedTools: bootstrapMode.disallowedTools,
        canCallTool: (toolName: string, input: unknown, options: { signal: AbortSignal }) => opts.canCallTool(toolName, input, mode, options),
        abort: opts.signal,
        settingsPath: opts.hookSettingsPath,
        wrapSpawn: opts.wrapSpawn,
        additionalDirectories: [getHapiBlobsDir(), ...(getAssistantRole()?.addDirs ?? [])],
        includePartialMessages: Boolean(opts.onProgressMessage),
    }

    if (!awaitingForkInit) {
        const first = await applyInitialTurn();
        if (!first) {
            return;
        }
        initial = first;
        sdkOptions.permissionMode = nativePermissionMode(first.mode.permissionMode);
        sdkOptions.model = first.mode.model;
        sdkOptions.effort = first.mode.effort;
        sdkOptions.fallbackModel = first.mode.fallbackModel;
        sdkOptions.customSystemPrompt = first.mode.customSystemPrompt
            ? first.mode.customSystemPrompt + '\n\n' + hapiSystemPrompt
            : undefined;
        sdkOptions.appendSystemPrompt = first.mode.appendSystemPrompt
            ? first.mode.appendSystemPrompt + '\n\n' + hapiSystemPrompt
            : hapiSystemPrompt;
        sdkOptions.allowedTools = first.mode.allowedTools
            ? first.mode.allowedTools.concat(opts.allowedTools)
            : opts.allowedTools;
        sdkOptions.disallowedTools = first.mode.disallowedTools;
    }

    // Track thinking state
    let thinking = false;
    const updateThinking = (newThinking: boolean) => {
        if (thinking !== newThinking) {
            thinking = newThinking;
            logger.debug(`[claudeRemote] Thinking state changed to: ${thinking}`);
            if (opts.onThinkingChange) {
                opts.onThinkingChange(thinking);
            }
        }
    };

    // Resolve the executable only after the first message is taken: a missing
    // claude then fails with that message in flight, so the launcher's
    // failure cap can drop it instead of retrying the still-queued message forever.
    sdkOptions.pathToClaudeCodeExecutable = getDefaultClaudeCodePath();

    // Start the loop
    let accountIdentityRequested = false;
    const response = query({
        prompt: messages,
        options: sdkOptions,
    });

    let nextMessageFetchInFlight = false;
    let inputEnded = false;
    let nextMessageFetchSeq = 0;
    let streamMessageSeq = 0;
    let resultSeq = 0;

    const scheduleNextMessage = () => {
        if (nextMessageFetchInFlight || inputEnded) {
            logger.debug(
                `${debugPrefix} scheduleNextMessage skipped ` +
                `(inFlight=${nextMessageFetchInFlight}, inputEnded=${inputEnded})`
            );
            return;
        }

        const fetchId = ++nextMessageFetchSeq;
        const startedAt = Date.now();
        nextMessageFetchInFlight = true;
        logger.debug(`${debugPrefix} scheduleNextMessage start fetchId=${fetchId}`);
        void (async () => {
            try {
                const next = await opts.nextMessage();
                if (!next) {
                    inputEnded = true;
                    messages.end();
                    logger.debug(
                        `${debugPrefix} nextMessage resolved null fetchId=${fetchId} elapsedMs=${Date.now() - startedAt}; input ended`
                    );
                    return;
                }
                mode = next.mode;
                messages.push({ type: 'user', message: { role: 'user', content: next.message } });
                logger.debug(
                    `${debugPrefix} nextMessage resolved fetchId=${fetchId} elapsedMs=${Date.now() - startedAt} ` +
                    `messageLength=${next.message.length} permissionMode=${next.mode.permissionMode}`
                );
            } catch (e) {
                inputEnded = true;
                if (e instanceof AbortError) {
                    messages.end();
                    logger.debug(`${debugPrefix} nextMessage aborted fetchId=${fetchId}`);
                    return;
                }
                messages.setError(e instanceof Error ? e : new Error(String(e)));
                logger.debug(`${debugPrefix} nextMessage error fetchId=${fetchId}`, e);
            } finally {
                nextMessageFetchInFlight = false;
                logger.debug(`${debugPrefix} scheduleNextMessage done fetchId=${fetchId}`);
            }
        })();
    };

    updateThinking(true);
    try {
        logger.debug(`[claudeRemote] Starting to iterate over response`);

        for await (const message of response) {
            // Deltas arrive many times a second and only feed the progress
            // signal; the finished block still comes as its own message.
            opts.onProgressMessage?.(message);
            if (message.type === 'stream_event') {
                continue;
            }
            streamMessageSeq += 1;
            logger.debug(
                `${debugPrefix} stream message #${streamMessageSeq} type=${message.type} ` +
                `subtype=${'subtype' in message ? String((message as any).subtype) : 'n/a'}`
            );
            logger.debugLargeJson(`[claudeRemote] Message ${message.type}`, message);

            // Autonomous rounds (background tasks, scheduled follow-ups) stream
            // assistant messages after the previous result flipped thinking off;
            // the SDK never re-fires its own thinking signal for them. Re-bump
            // here so the hub shows the round as working, not waiting.
            if (message.type === 'assistant') {
                updateThinking(true);
            }

            // Handle messages
            opts.onMessage(message);

            // Handle special system messages
            if (
                message.type === 'system'
                && message.subtype === 'hook_response'
                && (message as { hook_name?: string }).hook_name === 'SessionStart:fork'
                && awaitingForkInit
            ) {
                // A forked child starts query() before any prompt exists, and the
                // SDK only emits `init` after the first prompt is sent. The fork
                // itself materializes on the SessionStart:fork hook, so accept the
                // first child prompt from that signal instead of deadlocking on
                // an `init` that will not arrive until the prompt below is sent.
                awaitingForkInit = false;
                const first = await applyInitialTurn();
                if (!first) {
                    return;
                }
                initial = first;
            }

            if (message.type === 'system' && message.subtype === 'init') {
                // Start thinking when session initializes
                updateThinking(true);

                const systemInit = message as SDKSystemMessage;

                if (opts.onAccountIdentity && !accountIdentityRequested) {
                    accountIdentityRequested = true;
                    response.getAccountIdentity().then(opts.onAccountIdentity, (e) => {
                        logger.debug('[claudeRemote] getAccountIdentity failed', e);
                    });
                }

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                if (systemInit.session_id) {
                    logger.debug(`[claudeRemote] Waiting for session file to be written to disk: ${systemInit.session_id}`);
                    const projectDir = getProjectPath(opts.path);
                    const found = await awaitFileExist(join(projectDir, `${systemInit.session_id}.jsonl`));
                    logger.debug(`[claudeRemote] Session file found: ${systemInit.session_id} ${found}`);
                    const extras = forkedFrom && forkedFrom !== systemInit.session_id
                        ? { forkedFrom }
                        : undefined;
                    opts.onSessionFound(systemInit.session_id, extras);
                }

                // Fork: only accept the first child prompt after the native branch exists.
                if (awaitingForkInit) {
                    awaitingForkInit = false;
                    const first = await applyInitialTurn();
                    if (!first) {
                        return;
                    }
                    initial = first;
                }
            }

            // Capture the /compact outcome. Only a reported failure is recorded:
            // anything else leaves the success path untouched, so a status shape
            // we do not recognise cannot invent a failure.
            if (message.type === 'system' && message.subtype === 'status' && isCompactCommand) {
                const systemStatus = message as SDKSystemMessage;
                if (systemStatus.compact_result === 'failed') {
                    const reason = typeof systemStatus.compact_error === 'string'
                        ? systemStatus.compact_error.trim()
                        : '';
                    compactFailure = reason.length > 0 ? reason : 'Compaction failed';
                    logger.debug(`[claudeRemote] Compaction reported as failed: ${compactFailure}`);
                }
            }

            // Handle result messages
            if (message.type === 'result') {
                resultSeq += 1;
                updateThinking(false);
                logger.debug(
                    `${debugPrefix} result #${resultSeq} received; scheduling next user message ` +
                    `(nextInFlight=${nextMessageFetchInFlight}, inputEnded=${inputEnded})`
                );

                if (resultSeq === 1 && specialCommand.type === null && initial) {
                    opts.onFirstResult?.(initial.message);
                }

                let completionEvent: string | undefined;
                if (isCompactCommand) {
                    completionEvent = compactFailure
                        ? `Compaction failed: ${compactFailure}`
                        : 'Compaction completed';
                    logger.debug(`[claudeRemote] ${completionEvent}`);
                    isCompactCommand = false;
                    compactFailure = null;
                }

                // Flush the result carrier before completion, then announce ready.
                await opts.onReady(completionEvent);
                logger.debug(`${debugPrefix} onReady emitted for result #${resultSeq}`);

                // Pull next user message without blocking response stream processing.
                // Claude may emit autonomous async messages (e.g. scheduled tasks) after a result,
                // and we must keep consuming those messages immediately.
                scheduleNextMessage();
            }

            // Handle tool result
            if (message.type === 'user') {
                const msg = message as SDKUserMessage;
                if (msg.message.role === 'user' && Array.isArray(msg.message.content)) {
                    for (let c of msg.message.content) {
                        if (c.type === 'tool_result' && c.tool_use_id && opts.isAborted(c.tool_use_id)) {
                            logger.debug('[claudeRemote] Tool aborted, exiting claudeRemote');
                            logger.debug(`${debugPrefix} tool aborted via tool_result; exiting stream loop`);
                            return;
                        }
                    }
                }
            }
        }
        logger.debug(`${debugPrefix} response stream exhausted`);
    } catch (e) {
        if (e instanceof AbortError) {
            logger.debug(`[claudeRemote] Aborted`);
            // Ignore
        } else {
            logger.debug(`${debugPrefix} response stream error`, e);
            throw e;
        }
    } finally {
        logger.debug(
            `${debugPrefix} finally ` +
            `(streamMessages=${streamMessageSeq}, results=${resultSeq}, nextFetches=${nextMessageFetchSeq}, inputEnded=${inputEnded})`
        );
        updateThinking(false);
    }
}
