import type { McpServer, SessionOptions } from "@botiverse/oar";
import { isLeaderLaunch, YUKI_MCP_BRIDGE_NAME } from "@yuki/runtimes";

/**
 * For runtimes that accept stdio but refuse credentials, the daemon can keep
 * credentials behind a private socket. Only a local host build does this for
 * caller-supplied commands. The machine catalog belongs to this daemon either way.
 */
export function selectMcpServers(
  given: SessionOptions,
  catalog: readonly McpServer[],
  options: {
    hostBuild: boolean;
    canBridgeLocalStdio: boolean;
    loginOverlay: Readonly<Record<string, string>>;
  },
): { given: SessionOptions; local: McpServer[]; direct: McpServer[] } {
  if (isLeaderLaunch(given)) {
    return { given, local: [], direct: [] };
  }
  const { hostBuild, canBridgeLocalStdio, loginOverlay } = options;
  const hasOverlay = Object.keys(loginOverlay).length > 0;
  const withLoginEnv = (server: McpServer): McpServer =>
    hasOverlay && "command" in server
      ? { ...server, env: { ...loginOverlay, ...server.env } }
      : server;

  const local: McpServer[] = [];
  if (hostBuild && canBridgeLocalStdio && Array.isArray(given.mcpServers)) {
    const kept: McpServer[] = [];
    for (const server of given.mcpServers) {
      if (
        "command" in server &&
        server.env !== undefined &&
        Object.keys(server.env).length > 0
      ) {
        local.push(withLoginEnv(server));
      } else {
        kept.push(server);
      }
    }
    if (local.length > 0) {
      given = { ...given, mcpServers: kept };
    }
  }
  const direct: McpServer[] = [];
  const target = canBridgeLocalStdio ? local : direct;
  for (const server of catalog) {
    target.push(withLoginEnv(server));
  }
  return { given, local, direct };
}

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
    ((given.mcpServers?.length !== undefined &&
      Boolean(given.mcpServers?.length)) ||
      bridged.length > 1 ||
      bridged.some((server) => server.name !== YUKI_MCP_BRIDGE_NAME))
  ) {
    throw new Error("Leader sessions only accept the Yuki host bridge");
  }
  return { ...given, mcpServers: [...(given.mcpServers ?? []), ...bridged] };
}
