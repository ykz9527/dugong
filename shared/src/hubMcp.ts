/**
 * The MCP server the CLI registers with every agent. Agents see its tools as
 * `mcp__dugong__<name>` (Claude, Codex), `mcp_dugong_<name>` (agy) or
 * `dugong_<name>` (OpenCode, Grok).
 */
export const HUB_MCP_SERVER_NAME = 'dugong'
const HUB_MCP_TOOL_PREFIX = `mcp__${HUB_MCP_SERVER_NAME}__`

/**
 * The server's name before 2026-12-22. Stored messages, standing grants and
 * sessions started before the upgrade still use it, so readers accept both.
 */
const LEGACY_HUB_MCP_SERVER_NAME = 'hapi'
const LEGACY_HUB_MCP_TOOL_PREFIX = `mcp__${LEGACY_HUB_MCP_SERVER_NAME}__`

export function toHubMcpToolId(name: string): string {
    return `${HUB_MCP_TOOL_PREFIX}${name}`
}

export function isHubMcpServerName(name: unknown): boolean {
    return name === HUB_MCP_SERVER_NAME || name === LEGACY_HUB_MCP_SERVER_NAME
}

/** Today's id for a hub tool recorded under the old server name; any other name is returned as is. */
export function canonicalHubMcpToolId(toolId: string): string {
    return toolId.startsWith(LEGACY_HUB_MCP_TOOL_PREFIX)
        ? toHubMcpToolId(toolId.slice(LEGACY_HUB_MCP_TOOL_PREFIX.length))
        : toolId
}

/** The bare name of a hub tool id (old or new server name), or null for any other tool. */
export function hubMcpToolName(toolId: string): string | null {
    const id = canonicalHubMcpToolId(toolId)
    return id.startsWith(HUB_MCP_TOOL_PREFIX) ? id.slice(HUB_MCP_TOOL_PREFIX.length) : null
}
