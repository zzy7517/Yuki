import type { McpServer, SessionOptions } from "@botiverse/oar";
import { isLeaderLaunch, YUKI_MCP_BRIDGE_NAME } from "@yuki/runtimes";

/**
 * Keep the host's per-session restrictions intact. Workers keep OAR's
 * unattended defaults. A Leader's only server can be the host's bridge,
 * never a forwarded command, HTTP endpoint or catalog proxy. Short-lived
 * title and JSON sessions have no tools.
 */
export function machineOptions(
  given: SessionOptions,
  bridged: McpServer[],
): SessionOptions {
  if (
    isLeaderLaunch(given) &&
    (given.mcpServers?.length ||
      bridged.length > 1 ||
      bridged.some((server) => server.name !== YUKI_MCP_BRIDGE_NAME))
  )
    throw new Error("Leader sessions only accept the Yuki host bridge");
  return { ...given, mcpServers: [...(given.mcpServers ?? []), ...bridged] };
}
