/**
 * dugong MCP server
 * Provides dugong CLI specific tools including chat session title management
 */

import { toHubMcpToolId } from '@hapi/protocol';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ASSISTANT_CONFIRM_TOOLS } from "@hapi/protocol";
import { ASSISTANT_TOOL_NAMES, registerAssistantTools } from "./assistantTools";
import { GOAL_LEAD_TOOL_NAMES, isGoalLead, registerGoalLeadTools } from "./goalLeadTools";
import { BUGFIX_TOOL_NAMES, registerBugfixTools } from "./bugfixTools";
import { HANDOFF_TOOL_NAMES, registerHandoffTools } from "./handoffTools";
import { TASK_MEMORY_TOOL_NAMES, registerTaskMemoryTools } from "./taskMemoryTools";
import { TASK_PROGRESS_TOOL_NAMES, registerTaskProgressTools } from "./taskProgressTools";
import { createServer, type IncomingMessage } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AddressInfo } from "node:net";
import { z } from "zod";
import { logger } from "@/ui/logger";
import { ApiSessionClient } from "@/api/apiSession";
import { randomUUID } from "node:crypto";
import {
    detectDisplayMediaMimeType,
    detectImageMimeType,
    detectVideoMimeType,
    readBoundedRegularFile,
    registerGeneratedImage,
} from "@/modules/common/generatedImages";
import type { InlineMediaSource } from "@/modules/common/inlineMediaSource";
import { DISPLAY_IMAGE_PROMPT_CURSOR, DISPLAY_MEDIA_PROMPT_CURSOR, DISPLAY_VIDEO_PROMPT_CURSOR } from "@/modules/common/displayImagePrompt";
import { resolveSkill } from "@/modules/common/skills";
import { resolveHubSkill } from "./hubSkillLookup";
import { AWAIT_BACKGROUND_TASK_TOOL_DESCRIPTION } from "@/modules/common/awaitBackgroundTaskPrompt";
import {
    INSPECT_PEER_TOOL_DESCRIPTION,
    PING_PEER_TOOL_DESCRIPTION,
    SESSION_ID_PREFIX_PARAM_DESCRIPTION,
} from '@hapi/protocol/sessionCitation'
import { PingPeerError, formatInspectPeerReport, formatPeerSessionsList, inspectPeer, listPeerSessions, peerListFetchLimit, pingPeer } from "@/modules/pingPeer/pingPeer";

export type HapiToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean };

/**
 * Runs a confirm-first assistant tool (`ASSISTANT_CONFIRM_TOOLS`): decides
 * whether and when `run` happens. For agents that do not ask before a tool
 * call themselves; Claude and Codex ask in their own permission flow.
 */
export type ConfirmToolGate = (
    name: string,
    args: Record<string, unknown>,
    run: () => Promise<HapiToolResult>
) => Promise<HapiToolResult>;

type StartHappyServerOptions = {
    /** Register the task assistant's memory and task tools. */
    assistant?: boolean;
    /**
     * Bug fix card: add `bug_report_progress`, and leave out the display and
     * peer tools, which read host files and act on other sessions from
     * outside the sandbox.
     */
    bugfix?: boolean;
    confirmTool?: ConfirmToolGate;
    emitTitleSummary?: boolean;
    enableChangeTitle?: boolean;
    skillLookup?: {
        workingDirectory: string;
        flavor: string;
    };
};

/** Registered on the MCP server, but never pre-approved via Claude --allowedTools. */
const CLAUDE_MANUAL_APPROVAL_HAPI_TOOLS = new Set([
    'display_media',
    'display_video',
    'ping_peer',
    'inspect_peer'
]);

/**
 * For the task assistant: looking at the person's own sessions is its job, so
 * inspect_peer is pre-approved; everything that acts on other work asks (or is
 * waved through by a standing grant in the permission handler).
 */
const ASSISTANT_MANUAL_APPROVAL_HAPI_TOOLS = new Set<string>([
    'display_media',
    'display_video',
    ...ASSISTANT_CONFIRM_TOOLS
]);

/**
 * Map dugong MCP tool names to Claude `--allowedTools` entries.
 * Keeps `display_media` / `display_video` (arbitrary local-path readers), `ping_peer`, and
 * `inspect_peer` off the auto-allow list so they still prompt.
 * `list_peers` stays allowed (discovery shortlist only).
 */
/** A goal lead reads its own cards' sessions all the time; that read is pre-approved. */
const GOAL_LEAD_MANUAL_APPROVAL_HAPI_TOOLS = new Set([
    'display_media',
    'display_video',
    'ping_peer'
]);

export function toClaudeAllowedHapiMcpTools(toolNames: string[], options: { assistant?: boolean } = {}): string[] {
    const manual = options.assistant
        ? ASSISTANT_MANUAL_APPROVAL_HAPI_TOOLS
        : isGoalLead() ? GOAL_LEAD_MANUAL_APPROVAL_HAPI_TOOLS : CLAUDE_MANUAL_APPROVAL_HAPI_TOOLS;
    return toolNames
        .filter((toolName) => !manual.has(toolName))
        .map((toolName) => toHubMcpToolId(toolName));
}

type ToolHandler = (args: Record<string, unknown>, extra: unknown) => Promise<HapiToolResult>;

/** Route every confirm-first tool registered on `mcp` from here on through `gate`. */
function gateConfirmTools(mcp: McpServer, gate: ConfirmToolGate): void {
    const confirm = new Set<string>(ASSISTANT_CONFIRM_TOOLS);
    const register = mcp.registerTool.bind(mcp) as (name: string, config: unknown, handler: ToolHandler) => unknown;
    const gated = (name: string, config: unknown, handler: ToolHandler) => register(
        name,
        config,
        confirm.has(name) ? (args, extra) => gate(name, args, () => handler(args, extra)) : handler
    );
    (mcp as unknown as { registerTool: typeof gated }).registerTool = gated;
}

function createHapiMcpServer(
    client: ApiSessionClient,
    emitTitleSummary: boolean,
    enableChangeTitle: boolean,
    skillLookup: StartHappyServerOptions['skillLookup'],
    confirmTool?: ConfirmToolGate,
    /**
     * Tools that act outside the agent's own reach, with this CLI's files and
     * hub credentials: the display tools read any host path, the peer tools
     * talk to other sessions. Off for a sandboxed bug fix card.
     */
    hostTools: boolean = true
): McpServer {
    const handler = async (title: string) => {
        logger.debug('[hapiMCP] Changing title to:', title);
        try {
            if (emitTitleSummary) {
                client.sendClaudeSessionMessage({
                    type: 'summary',
                    summary: title,
                    leafUuid: randomUUID()
                });
            }

            return { success: true };
        } catch (error) {
            return { success: false, error: String(error) };
        }
    };

    const mcp = new McpServer({
        name: "dugong MCP",
        version: "1.0.0",
    });
    if (confirmTool) {
        gateConfirmTools(mcp, confirmTool);
    }

    const changeTitleInputSchema: z.ZodTypeAny = z.object({
        title: z.string().describe('The new title for the chat session'),
    });

    const displayImageInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Absolute filesystem path of the local image to display to the human user. This file is sent for user display, not provided to the model for image inspection'),
        title: z.string().optional().describe('Optional display title or filename shown to the human user'),
    });

    const skillLookupInputSchema: z.ZodTypeAny = z.object({
        name: z.string().trim().min(1).max(128).describe('Exact skill name shown by dugong skill autocomplete'),
    });

    const displayVideoInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Local filesystem path of the video to display inline (mp4 or webm)'),
        title: z.string().optional().describe('Optional display title or filename for the video'),
    });

    const displayMediaInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Local filesystem path of the media or file to send to the user'),
        title: z.string().trim().min(1).max(255).optional().describe('Optional display title or filename'),
    });

    const pingPeerInputSchema: z.ZodTypeAny = z.object({
        sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
        message: z.string().min(1).describe('Message text to deliver to the target session'),
    });

    const awaitBackgroundTaskInputSchema: z.ZodTypeAny = z.object({
        taskId: z.string().trim().min(1).optional().describe('Id of the background task, as reported when the command was sent to the background (e.g. "Command running in background with ID: b1x2y3")'),
        pid: z.number().int().positive().optional().describe('Process id to wait on, when there is no background task id'),
    });

    const maxInlineMediaBytes = 25 * 1024 * 1024;

    const inspectPeerInputSchema: z.ZodTypeAny = z.object({
        sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
        messageLimit: z.number().int().min(1).max(100).optional().describe(
            'Recent message page size (default 30, max 100). Text snippets only.'
        ),
    });

    const listPeersInputSchema: z.ZodTypeAny = z.object({
        limit: z.number().int().min(1).max(100).optional().describe(
            'Max sessions to return (default 30, max 100). Newest updatedAt first.'
        ),
    });

    async function displayInlineMedia(
        args: { path: string; title?: string },
        mediaKind: 'image' | 'video' | 'media',
        toolName: 'display_image' | 'display_video' | 'display_media'
    ) {
        const bytes = await readBoundedRegularFile(args.path, maxInlineMediaBytes);
        const mimeType = mediaKind === 'video'
            ? detectVideoMimeType(bytes)
            : mediaKind === 'image'
                ? detectImageMimeType(bytes)
                : detectDisplayMediaMimeType(bytes);
        if (!mimeType) {
            throw new Error(mediaKind === 'video' ? 'Unsupported video content' : 'Unsupported image content');
        }

        const media = registerGeneratedImage({
            id: randomUUID(),
            path: args.path,
            fileName: args.title,
            mimeType,
            bytes
        });

        const source: InlineMediaSource = {
            ingress: 'mcp',
            toolName,
        };

        client.sendAgentMessage({
            type: 'generated-image',
            imageId: media.id,
            fileName: media.fileName,
            mimeType: media.mimeType,
            id: randomUUID(),
            source,
        });

        return media;
    }
    if (enableChangeTitle) {
        mcp.registerTool<any, any>('change_title', {
            description: 'Change the title of the current dugong chat session. Call once when the user\'s primary objective is clear; use a concise task title.',
            title: 'Change Chat Title',
            inputSchema: changeTitleInputSchema,
        }, async (args: { title: string }) => {
            const response = await handler(args.title);
            logger.debug('[hapiMCP] Response:', response);

            if (response.success) {
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Successfully changed chat title to: "${args.title}"`,
                        },
                    ],
                    isError: false,
                };
            }

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to change chat title: ${response.error || 'Unknown error'}`,
                    },
                ],
                isError: true,
            };
        });
    }

    if (hostTools) {
    mcp.registerTool<any, any>('display_image', {
        description: `Display a local image file to the human user inline in the current dugong chat session. ${DISPLAY_IMAGE_PROMPT_CURSOR}`,
        title: 'Display Image',
        inputSchema: displayImageInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[hapiMCP] Display image:', args.path);

        try {
            const image = await displayInlineMedia(args, 'image', 'display_image');

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Displayed image: ${image.fileName}`,
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[hapiMCP] Failed to display image:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to display image: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    mcp.registerTool<any, any>('display_video', {
        description: `Display a local mp4 or webm file inline in the current dugong chat session. ${DISPLAY_VIDEO_PROMPT_CURSOR}`,
        title: 'Display Video',
        inputSchema: displayVideoInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[hapiMCP] Display video:', args.path);

        try {
            const video = await displayInlineMedia(args, 'video', 'display_video');

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Displayed video: ${video.fileName}`,
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[hapiMCP] Failed to display video:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to display video: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    mcp.registerTool<any, any>('display_media', {
        description: `Send a local image, video, audio, or other file to the current dugong chat session. Recognized media is shown inline; other files use a download card. ${DISPLAY_MEDIA_PROMPT_CURSOR}`,
        title: 'Display Media',
        inputSchema: displayMediaInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[hapiMCP] Display media:', args.path);

        try {
            const media = await displayInlineMedia(args, 'media', 'display_media');
            return {
                content: [{ type: 'text' as const, text: `Displayed media: ${media.fileName}` }],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[hapiMCP] Failed to display media:', message);
            return {
                content: [{ type: 'text' as const, text: `Failed to display media: ${message}` }],
                isError: true,
            };
        }
    });

    mcp.registerTool<any, any>('ping_peer', {
        description: PING_PEER_TOOL_DESCRIPTION,
        title: 'Ping Peer Session',
        inputSchema: pingPeerInputSchema,
    }, async (args: { sessionIdPrefix: string; message: string }) => {
        logger.debug('[hapiMCP] ping_peer:', args.sessionIdPrefix);
        try {
            const result = await pingPeer({
                sessionIdPrefix: args.sessionIdPrefix,
                message: args.message,
                callerSessionId: client.sessionId,
            });
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Delivered to ${result.sessionId}${result.resumed ? ' (resumed)' : ''} (${result.name})`,
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof PingPeerError
                ? error.message
                : error instanceof Error
                    ? error.message
                    : String(error);
            logger.debug('[hapiMCP] ping_peer failed:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to ping peer: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    mcp.registerTool<any, any>('inspect_peer', {
        description: INSPECT_PEER_TOOL_DESCRIPTION,
        title: 'Inspect Peer Session',
        inputSchema: inspectPeerInputSchema,
    }, async (args: { sessionIdPrefix: string; messageLimit?: number }) => {
        logger.debug('[hapiMCP] inspect_peer:', args.sessionIdPrefix);
        try {
            const result = await inspectPeer({
                sessionIdPrefix: args.sessionIdPrefix,
                messageLimit: args.messageLimit,
                callerSessionId: client.sessionId,
            });
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: formatInspectPeerReport(result),
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof PingPeerError
                ? error.message
                : error instanceof Error
                    ? error.message
                    : String(error);
            logger.debug('[hapiMCP] inspect_peer failed:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to inspect peer: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    mcp.registerTool<any, any>('list_peers', {
        description: 'List peer dugong sessions on the same hub/namespace (id prefix, active, flavor, name). Uses this session\'s hub credentials - works from runner-spawned agents without being on the hub host. Prefer this over shelling `dugong ping-peer --list`. Then call inspect_peer / ping_peer with a listed id.',
        title: 'List Peer Sessions',
        inputSchema: listPeersInputSchema,
    }, async (args: { limit?: number }) => {
        logger.debug('[hapiMCP] list_peers');
        try {
            const limit = args.limit ?? 30;
            const sessions = await listPeerSessions({
                limit: peerListFetchLimit(limit, { excludeCaller: true }),
                callerSessionId: client.sessionId,
            });
            const peers = sessions.filter((session) => session.id !== client.sessionId);
            const hasMore = peers.length > limit;
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: formatPeerSessionsList(peers, {
                            maxRows: limit,
                            hasMore,
                        }),
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof PingPeerError
                ? error.message
                : error instanceof Error
                    ? error.message
                    : String(error);
            logger.debug('[hapiMCP] list_peers failed:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to list peers: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });
    }

    mcp.registerTool<any, any>('await_background_task', {
        description: AWAIT_BACKGROUND_TASK_TOOL_DESCRIPTION,
        title: 'Await Background Task',
        inputSchema: awaitBackgroundTaskInputSchema,
    }, async (args: { taskId?: string; pid?: number }) => {
        logger.debug('[hapiMCP] await_background_task:', args);
        const result = client.awaitedBackgroundTasks.declare(args);
        if (!result.ok) {
            return { content: [{ type: 'text' as const, text: result.error }], isError: true };
        }
        const target = args.taskId ? `background task ${args.taskId}` : `pid ${args.pid}`;
        const text = `Waiting on ${target}: the task card stays in running until it finishes or you start another turn.`
            + (result.warning ? ` Note: ${result.warning}` : '');
        return { content: [{ type: 'text' as const, text }], isError: false };
    });

    if (skillLookup) {
        mcp.registerTool<any, any>('skill_lookup', {
            description: 'Load a dugong skill by exact name. When a user message starts with $name, call this tool with that name before acting.',
            title: 'Look Up Skill',
            inputSchema: skillLookupInputSchema,
        }, async (args: { name: string }) => {
            logger.debug('[hapiMCP] Looking up skill:', args.name);
            try {
                const localSkill = await resolveSkill(args.name, skillLookup.workingDirectory, {
                    flavor: skillLookup.flavor
                });
                const hubSkill = localSkill
                    ? null
                    : await resolveHubSkill(client.sessionId, args.name);
                const skill = localSkill ?? hubSkill;
                if (!skill) {
                    throw new Error(`Skill not found: ${args.name}`);
                }

                const header = [
                    `Skill: ${skill.name}`,
                    ...(hubSkill ? [`Source: ${hubSkill.source} (${hubSkill.repoName})`] : []),
                    ...(skill.description ? [`Description: ${skill.description}`] : [])
                ].join('\n');
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `${header}\n\n${skill.body}`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.debug('[hapiMCP] Failed to look up skill:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to look up skill: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });
    }

    return mcp;
}

function readMcpSessionId(req: IncomingMessage): string | undefined {
    const raw = req.headers['mcp-session-id'];
    if (typeof raw === 'string') {
        return raw;
    }
    if (Array.isArray(raw)) {
        return raw[0];
    }
    return undefined;
}

export async function startHappyServer(client: ApiSessionClient, options: StartHappyServerOptions = {}) {
    const emitTitleSummary = options.emitTitleSummary ?? true;
    const enableChangeTitle = options.enableChangeTitle ?? true;
    const transports = new Map<string, StreamableHTTPServerTransport>();
    const mcps = new Map<string, McpServer>();

    const createMcpTransport = () => {
        const mcp = createHapiMcpServer(client, emitTitleSummary, enableChangeTitle, options.skillLookup, options.confirmTool, !options.bugfix);
        if (options.bugfix) {
            registerBugfixTools({
                registerTool: (name, config, handler) => mcp.registerTool<any, any>(name, config, handler)
            }, client.sessionId);
        }
        if (options.assistant) {
            // `<any, any>` as for the tools above: the SDK types its schemas
            // against its own copy of zod.
            registerAssistantTools({
                registerTool: (name, config, handler) => mcp.registerTool<any, any>(name, config, handler)
            }, client.sessionId);
        }
        const goalLead = !options.bugfix && !options.assistant && isGoalLead();
        if (goalLead) {
            registerGoalLeadTools({
                registerTool: (name, config, handler) => mcp.registerTool<any, any>(name, config, handler)
            }, client.sessionId);
        }
        if (!options.bugfix && !options.assistant && !goalLead) {
            registerHandoffTools({
                registerTool: (name, config, handler) => mcp.registerTool<any, any>(name, config, handler)
            }, client.sessionId);
            registerTaskMemoryTools({
                registerTool: (name, config, handler) => mcp.registerTool<any, any>(name, config, handler)
            }, client.sessionId);
            registerTaskProgressTools({
                registerTool: (name, config, handler) => mcp.registerTool<any, any>(name, config, handler)
            }, client.sessionId);
        }
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sessionId) => {
                transports.set(sessionId, transport);
                mcps.set(sessionId, mcp);
            },
            onsessionclosed: (sessionId) => {
                transports.delete(sessionId);
                const server = mcps.get(sessionId);
                mcps.delete(sessionId);
                void server?.close();
            },
        });
        void mcp.connect(transport);
        return transport;
    };

    const server = createServer(async (req, res) => {
        try {
            const sessionId = readMcpSessionId(req);
            const transport = sessionId
                ? transports.get(sessionId)
                : createMcpTransport();

            if (!transport) {
                if (!res.headersSent) {
                    res.writeHead(404).end();
                }
                return;
            }

            await transport.handleRequest(req, res);
        } catch (error) {
            logger.debug("Error handling request:", error);
            if (!res.headersSent) {
                res.writeHead(500).end();
            }
        }
    });

    const baseUrl = await new Promise<URL>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address() as AddressInfo;
            resolve(new URL(`http://127.0.0.1:${addr.port}`));
        });
    });

    const mcpUrl = baseUrl.toString();
    client.updateMetadata((metadata) => ({
        ...metadata,
        hapiMcpUrl: mcpUrl,
    }));

    const hostToolNames = options.bugfix ? [] : ['display_image', 'display_video', 'display_media', 'list_peers', 'ping_peer', 'inspect_peer'];
    const toolNames = enableChangeTitle
        ? ['change_title', ...hostToolNames, 'await_background_task']
        : [...hostToolNames, 'await_background_task'];
    if (options.bugfix) {
        toolNames.push(...BUGFIX_TOOL_NAMES);
    }
    if (options.skillLookup) {
        toolNames.push('skill_lookup');
    }
    if (options.assistant) {
        toolNames.push(...ASSISTANT_TOOL_NAMES);
    }
    if (!options.bugfix && !options.assistant && isGoalLead()) {
        toolNames.push(...GOAL_LEAD_TOOL_NAMES);
    } else if (!options.bugfix && !options.assistant) {
        toolNames.push(...HANDOFF_TOOL_NAMES, ...TASK_MEMORY_TOOL_NAMES, ...TASK_PROGRESS_TOOL_NAMES);
    }

    return {
        url: mcpUrl,
        toolNames,
        stop: () => {
            logger.debug('[hapiMCP] Stopping server');
            for (const mcp of mcps.values()) {
                mcp.close();
            }
            transports.clear();
            mcps.clear();
            server.close();
        }
    };
}
