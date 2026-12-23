import type { McpServer } from "@botiverse/oar";
import { filterLeaderMcpServers } from "@yuki/runtimes";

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
 * built-in browser server (`yuki-browser`) and catalog servers are added beside that server,
 * never in its place and never under its name. Leader sessions are hard-filtered through
 * `filterLeaderMcpServers` so `yuki-browser` and catalog servers can never enter a Leader run.
 */
export function mergeMcpServers(
  yuki: McpServer | undefined,
  catalog: readonly McpServer[],
  options?: { readonly leader?: boolean },
): McpServer[] {
  const out: McpServer[] = [];
  if (yuki !== undefined) {
    out.push(yuki);
  }
  const taken = new Set<string>(yuki === undefined ? [] : [yuki.name]);
  for (const server of catalog) {
    if (taken.has(server.name)) {
      continue;
    }
    taken.add(server.name);
    out.push(server);
  }
  return options?.leader === true ? filterLeaderMcpServers(out) : out;
}
