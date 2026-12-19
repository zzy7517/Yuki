import type { McpServer } from "@botiverse/oar";

/**
 * What a session is opened with, beside the task tools. `serversFor` reads the catalog at the
 * moment the session starts: a server deleted or switched off after that stays on a session
 * already running, and is absent from the next one.
 */
export interface SessionMcp {
  serversFor(agentId: string, runtime: string): readonly McpServer[];
}

/**
 * The task tools stay the server they were (`yuki`, so their names stay `mcp__yuki__*`). The
 * catalog is added beside that server, never in its place and never under its name.
 */
export function mergeMcpServers(
  yuki: McpServer | undefined,
  catalog: readonly McpServer[],
): McpServer[] {
  const out: McpServer[] = [];
  if (yuki !== undefined) {
    out.push(yuki);
  }
  const taken = yuki?.name;
  for (const server of catalog) {
    if (server.name === taken) {
      continue;
    }
    out.push(server);
  }
  return out;
}
