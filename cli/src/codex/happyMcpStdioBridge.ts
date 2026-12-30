/**
 * dugong MCP STDIO Bridge
 *
 * Minimal STDIO MCP server exposing dugong tools such as `change_title`, `display_image`, `display_video`, `display_media`, `list_peers`, `ping_peer`, and `inspect_peer`.
 * On invocation it forwards the tool call to an existing dugong HTTP MCP server
 * using the StreamableHTTPClientTransport.
 *
 * Configure the target HTTP MCP URL via env var `DUGONG_HTTP_MCP_URL` or
 * via CLI flag `--url <http://127.0.0.1:PORT>`.
 *
 * Note: This process must not print to stdout as it would break MCP STDIO.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { DISPLAY_IMAGE_PROMPT_CURSOR, DISPLAY_MEDIA_PROMPT_CURSOR, DISPLAY_VIDEO_PROMPT_CURSOR } from '@/modules/common/displayImagePrompt';
import {
  INSPECT_PEER_TOOL_DESCRIPTION,
  PING_PEER_TOOL_DESCRIPTION,
  SESSION_ID_PREFIX_PARAM_DESCRIPTION,
} from '@hapi/protocol/sessionCitation';
import { ASSISTANT_TOOL_NAMES, registerAssistantTools, type AssistantToolRegistrar } from '@/claude/utils/assistantTools';
import { BUGFIX_TOOL_NAMES, registerBugfixTools, type BugfixToolRegistrar } from '@/claude/utils/bugfixTools';
import { GOAL_LEAD_TOOL_NAMES, registerGoalLeadTools } from '@/claude/utils/goalLeadTools';
import { HANDOFF_TOOL_NAMES, registerHandoffTools, type HandoffToolRegistrar } from '@/claude/utils/handoffTools';
import { TASK_MEMORY_TOOL_NAMES, registerTaskMemoryTools, type TaskMemoryToolRegistrar } from '@/claude/utils/taskMemoryTools';
import { TASK_PROGRESS_TOOL_NAMES, registerTaskProgressTools, type TaskProgressToolRegistrar } from '@/claude/utils/taskProgressTools';
import { ASSISTANT_CONFIRM_TOOLS } from '@hapi/protocol';

const DEFAULT_TOOL_NAMES = ['change_title', 'display_image', 'display_video', 'display_media', 'list_peers', 'ping_peer', 'inspect_peer', 'submit_handoff', 'memory_read', 'report_progress'];

function parseArgs(argv: string[]): { url: string | null; toolNames: Set<string> } {
  let url: string | null = null;
  let toolNames = new Set(DEFAULT_TOOL_NAMES);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && i + 1 < argv.length) {
      url = argv[i + 1];
      i++;
    } else if (a === '--tools' && i + 1 < argv.length) {
      toolNames = new Set(argv[i + 1].split(',').map((name) => name.trim()).filter(Boolean));
      i++;
    }
  }
  return { url, toolNames };
}

export async function runHappyMcpStdioBridge(
  argv: string[],
  options?: { transport?: Transport }
): Promise<void> {
  try {
    // Resolve target HTTP MCP URL
    const { url: urlFromArgs, toolNames } = parseArgs(argv);
    const baseUrl = urlFromArgs || process.env.DUGONG_HTTP_MCP_URL || '';

    if (!baseUrl) {
      // Write to stderr; never stdout.
      process.stderr.write(
        '[dugong-mcp] Missing target URL. Set DUGONG_HTTP_MCP_URL or pass --url <http://127.0.0.1:PORT>\n'
      );
      process.exit(2);
    }

    let httpClient: Client | null = null;
    // A confirm-first tool may wait for the person in the server (agy's
    // assistant holds up to 150 s), past the SDK's 60 s request default.
    const confirmTools = new Set<string>(ASSISTANT_CONFIRM_TOOLS);
    const confirmCallOptions = { timeout: 175_000 };

    async function ensureHttpClient(): Promise<Client> {
      if (httpClient) return httpClient;
      const client = new Client(
        { name: 'dugong-stdio-bridge', version: '1.0.0' },
        { capabilities: {} }
      );

      const transport = new StreamableHTTPClientTransport(new URL(baseUrl));
      await client.connect(transport);
      httpClient = client;
      return client;
    }

    // Create STDIO MCP server
    const server = new McpServer({
      name: 'dugong MCP Bridge',
      version: '1.0.0',
    });

    // Register tools and forward to HTTP MCP
    const changeTitleInputSchema: z.ZodTypeAny = z.object({
      title: z.string().describe('The new title for the chat session'),
    });

    if (toolNames.has('change_title')) {
      server.registerTool<any, any>(
        'change_title',
        {
          description: 'Change the title of the current chat session',
          title: 'Change Chat Title',
          inputSchema: changeTitleInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'change_title', arguments: args });
            // Pass-through response from HTTP server
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to change chat title: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }



    const displayImageInputSchema: z.ZodTypeAny = z.object({
      path: z.string().describe('Absolute filesystem path of the local image to display to the human user. This file is sent for user display, not provided to the model for image inspection'),
      title: z.string().optional().describe('Optional display title or filename shown to the human user'),
    });

    if (toolNames.has('display_image')) {
      server.registerTool<any, any>(
        'display_image',
        {
          description: `Display a local image file to the human user inline in the current dugong chat session. ${DISPLAY_IMAGE_PROMPT_CURSOR}`,
          title: 'Display Image',
          inputSchema: displayImageInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'display_image', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to display image: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const displayVideoInputSchema: z.ZodTypeAny = z.object({
      path: z.string().describe('Local filesystem path of the video to display inline (mp4 or webm)'),
      title: z.string().optional().describe('Optional display title or filename for the video'),
    });

    if (toolNames.has('display_video')) {
      server.registerTool<any, any>(
        'display_video',
        {
          description: `Display a local mp4 or webm file inline in the current dugong chat session. ${DISPLAY_VIDEO_PROMPT_CURSOR}`,
          title: 'Display Video',
          inputSchema: displayVideoInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'display_video', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to display video: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const displayMediaInputSchema: z.ZodTypeAny = z.object({
      path: z.string().describe('Local filesystem path of the media or file to send to the user'),
      title: z.string().trim().min(1).max(255).optional().describe('Optional display title or filename'),
    });

    if (toolNames.has('display_media')) {
      server.registerTool<any, any>(
        'display_media',
        {
          description: `Send a local image, video, audio, or other file to the current dugong chat session. ${DISPLAY_MEDIA_PROMPT_CURSOR}`,
          title: 'Display Media',
          inputSchema: displayMediaInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            return await client.callTool({ name: 'display_media', arguments: args }) as any;
          } catch (error) {
            return {
              content: [{ type: 'text' as const, text: `Failed to display media: ${error instanceof Error ? error.message : String(error)}` }],
              isError: true,
            };
          }
        }
      );
    }

    const pingPeerInputSchema: z.ZodTypeAny = z.object({
      sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
      message: z.string().min(1).describe('Message text to deliver to the target session'),
    });

    if (toolNames.has('ping_peer')) {
      server.registerTool<any, any>(
        'ping_peer',
        {
          description: PING_PEER_TOOL_DESCRIPTION,
          title: 'Ping Peer Session',
          inputSchema: pingPeerInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'ping_peer', arguments: args }, undefined, confirmCallOptions);
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to ping peer: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const inspectPeerInputSchema: z.ZodTypeAny = z.object({
      sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
      messageLimit: z.number().int().min(1).max(100).optional().describe(
        'Recent message page size (default 30, max 100). Text snippets only.'
      ),
    });

    if (toolNames.has('inspect_peer')) {
      server.registerTool<any, any>(
        'inspect_peer',
        {
          description: INSPECT_PEER_TOOL_DESCRIPTION,
          title: 'Inspect Peer Session',
          inputSchema: inspectPeerInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'inspect_peer', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to inspect peer: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const listPeersInputSchema: z.ZodTypeAny = z.object({
      limit: z.number().int().min(1).max(100).optional().describe(
        'Max sessions to return (default 30, max 100). Newest updatedAt first.'
      ),
    });

    if (toolNames.has('list_peers')) {
      server.registerTool<any, any>(
        'list_peers',
        {
          description: 'List peer dugong sessions on the same hub/namespace (id prefix, active, flavor, name). Uses this session\'s hub credentials - works from runner-spawned agents without being on the hub host. Prefer this over shelling `dugong ping-peer --list`. Then call inspect_peer / ping_peer with a listed id.',
          title: 'List Peer Sessions',
          inputSchema: listPeersInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'list_peers', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to list peers: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    const skillLookupInputSchema: z.ZodTypeAny = z.object({
      name: z.string().trim().min(1).max(128).describe('Exact skill name shown by dugong skill autocomplete'),
    });

    if (toolNames.has('skill_lookup')) {
      server.registerTool<any, any>(
        'skill_lookup',
        {
          description: 'Load a dugong skill by exact name. When a user message starts with $name, call this tool with that name before acting.',
          title: 'Look Up Skill',
          inputSchema: skillLookupInputSchema,
        },
        async (args: Record<string, unknown>) => {
          try {
            const client = await ensureHttpClient();
            const response = await client.callTool({ name: 'skill_lookup', arguments: args });
            return response as any;
          } catch (error) {
            return {
              content: [
                { type: 'text' as const, text: `Failed to look up skill: ${error instanceof Error ? error.message : String(error)}` },
              ],
              isError: true,
            };
          }
        }
      );
    }

    // Goal lead tools: `goal_get` exists in both assistantTools (takes goalId)
    // and goalLeadTools (no args; hub resolves the goal from DUGONG_GOAL_LEAD).
    // Presence of any goal-lead-only tool identifies a goal-lead bridge so
    // `goal_get` uses the goal-lead schema rather than the assistant schema.
    const isGoalLeadBridge = GOAL_LEAD_TOOL_NAMES.some(
      (name) => name !== 'goal_get' && toolNames.has(name)
    );
    const goalLeadToolNames = isGoalLeadBridge
      ? new Set<string>(GOAL_LEAD_TOOL_NAMES.filter((name) => toolNames.has(name)))
      : new Set<string>();
    if (goalLeadToolNames.size > 0) {
      // Above goalLeadTools.ts's 120 s hub call timeout so card spawns / merges
      // never hit the 60 s MCP SDK default.
      const goalLeadCallOptions = { timeout: 130_000 };
      const forwarding: AssistantToolRegistrar = {
        registerTool: (name, config) => {
          if (!goalLeadToolNames.has(name)) return;
          server.registerTool<any, any>(name, config, async (args: Record<string, unknown>) => {
            try {
              const client = await ensureHttpClient();
              return await client.callTool({ name, arguments: args }, undefined, goalLeadCallOptions) as any;
            } catch (error) {
              return {
                content: [{ type: 'text' as const, text: `Failed: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true,
              };
            }
          });
        },
      };
      registerGoalLeadTools(forwarding, '');
    }

    // Task assistant tools: take their definitions from the HTTP server's own
    // registration and swap each handler for a forward, so the schemas live in
    // one place. The HTTP side already knows the session.
    const assistantToolNames = new Set<string>(
      ASSISTANT_TOOL_NAMES.filter((name) => toolNames.has(name) && !goalLeadToolNames.has(name))
    );
    if (assistantToolNames.size > 0) {
      const forwarding: AssistantToolRegistrar = {
        registerTool: (name, config) => {
          if (!assistantToolNames.has(name)) return;
          server.registerTool<any, any>(name, config, async (args: Record<string, unknown>) => {
            try {
              const client = await ensureHttpClient();
              return await client.callTool(
                { name, arguments: args },
                undefined,
                confirmTools.has(name) ? confirmCallOptions : undefined
              ) as any;
            } catch (error) {
              return {
                content: [{ type: 'text' as const, text: `Failed: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true,
              };
            }
          });
        },
      };
      registerAssistantTools(forwarding, '');
    }

    // Bugfix progress tool: same pattern, with a timeout above the HTTP
    // server's 180 s PR-opening call so `fixed` never hits the 60 s SDK default.
    const bugfixToolNames = new Set<string>(BUGFIX_TOOL_NAMES.filter((name) => toolNames.has(name)));
    if (bugfixToolNames.size > 0) {
      const bugfixCallOptions = { timeout: 190_000 };
      const forwarding: BugfixToolRegistrar = {
        registerTool: (name, config) => {
          if (!bugfixToolNames.has(name)) return;
          server.registerTool<any, any>(name, config, async (args: Record<string, unknown>) => {
            try {
              const client = await ensureHttpClient();
              return await client.callTool({ name, arguments: args }, undefined, bugfixCallOptions) as any;
            } catch (error) {
              return {
                content: [{ type: 'text' as const, text: `Failed: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true,
              };
            }
          });
        },
      };
      registerBugfixTools(forwarding, '');
    }

    const handoffToolNames = new Set<string>(HANDOFF_TOOL_NAMES.filter((name) => toolNames.has(name)));
    if (handoffToolNames.size > 0) {
      const forwarding: HandoffToolRegistrar = {
        registerTool: (name, config) => {
          if (!handoffToolNames.has(name)) return;
          server.registerTool<any, any>(name, config, async (args: Record<string, unknown>) => {
            try {
              const client = await ensureHttpClient();
              return await client.callTool({ name, arguments: args }) as any;
            } catch (error) {
              return {
                content: [{ type: 'text' as const, text: `Failed: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true,
              };
            }
          });
        },
      };
      registerHandoffTools(forwarding, '');
    }

    const taskMemoryToolNames = new Set<string>(
      TASK_MEMORY_TOOL_NAMES.filter((name) => toolNames.has(name) && !assistantToolNames.has(name))
    );
    if (taskMemoryToolNames.size > 0) {
      const forwarding: TaskMemoryToolRegistrar = {
        registerTool: (name, config) => {
          if (!taskMemoryToolNames.has(name)) return;
          server.registerTool<any, any>(name, config, async (args: Record<string, unknown>) => {
            try {
              const client = await ensureHttpClient();
              return await client.callTool({ name, arguments: args }) as any;
            } catch (error) {
              return {
                content: [{ type: 'text' as const, text: `Failed: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true,
              };
            }
          });
        },
      };
      registerTaskMemoryTools(forwarding, '');
    }

    const taskProgressToolNames = new Set<string>(TASK_PROGRESS_TOOL_NAMES.filter((name) => toolNames.has(name)));
    if (taskProgressToolNames.size > 0) {
      const forwarding: TaskProgressToolRegistrar = {
        registerTool: (name, config) => {
          if (!taskProgressToolNames.has(name)) return;
          server.registerTool<any, any>(name, config, async (args: Record<string, unknown>) => {
            try {
              const client = await ensureHttpClient();
              return await client.callTool({ name, arguments: args }) as any;
            } catch (error) {
              return {
                content: [{ type: 'text' as const, text: `Failed: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true,
              };
            }
          });
        },
      };
      registerTaskProgressTools(forwarding, '');
    }

    // Start STDIO transport (or caller-supplied transport for tests)
    const transport = options?.transport ?? new StdioServerTransport();
    await server.connect(transport);
  } catch (err) {
    try {
      process.stderr.write(`[dugong-mcp] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    } finally {
      process.exit(1);
    }
  }
}
