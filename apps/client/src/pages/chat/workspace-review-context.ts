import type { PluginActionContext } from "@yuki/client-contracts";

/** Both review toolbars omit absent identifiers. An empty snapshot means working changes. */
export function reviewContext(
  taskId: string | undefined,
  directoryId: string | undefined,
  committed: string | undefined,
): PluginActionContext {
  return {
    ...(taskId !== undefined && taskId !== "" ? { taskId } : {}),
    ...(directoryId !== undefined && directoryId !== "" ? { directoryId } : {}),
    ...(committed !== undefined && committed !== "" ? { committed } : {}),
  };
}
