import type { Runtime, AvailableInstallation } from "@botiverse/oar";
import type {
  InventoryKind,
  InventoryItem,
  RuntimeList,
  SlashList,
} from "@yuki/client-contracts";
import { slashCatalog, type SlashEntry } from "./slash";

/** Whitelist metadata even for a user-supplied adapter. */
function project(item: InventoryItem): InventoryItem {
  const {
    name,
    description,
    aliases,
    argumentHint,
    source,
    path,
    scope,
    plugin,
    enabled,
    userInvocable,
    disableModelInvocation,
    status,
    authStatus,
    toolCount,
    mcpServerId,
    active,
    loaded,
  } = item;
  return {
    name,
    description,
    aliases,
    argumentHint,
    source,
    path,
    scope,
    plugin,
    enabled,
    userInvocable,
    disableModelInvocation,
    status,
    authStatus,
    toolCount,
    mcpServerId,
    active,
    loaded,
  } as InventoryItem;
}

export async function readList(
  runtime: Runtime,
  cwd: string,
  kind: InventoryKind,
  installation?: AvailableInstallation,
): Promise<RuntimeList> {
  try {
    const found = installation ?? (await runtime.installation?.());
    if (found?.kind !== "available")
      return { kind: "unavailable", code: "installation" };
    const result = await runtime[kind](found, { cwd });
    if (result.kind !== "ok") return { kind: result.kind, code: result.code };
    const { observedAt, partial, view, items } = result;
    return { kind: "ok", observedAt, partial, view, items: items.map(project) };
  } catch {
    return { kind: "unavailable", code: "query_failed" };
  }
}

export async function readSlash(
  runtime: Runtime,
  cwd: string,
  pluginCommands: readonly SlashEntry[] = [],
): Promise<SlashList> {
  const found = await runtime.installation?.().catch(() => undefined);
  if (found?.kind !== "available")
    return {
      commands: slashCatalog([], [], pluginCommands),
      status: pluginCommands.length > 0 ? "partial" : "unavailable",
    };
  const [commands, skills] = await Promise.all([
    readList(runtime, cwd, "commands", found),
    readList(runtime, cwd, "skills", found),
  ]);
  const lists = [commands, skills];
  const status = lists.every((list) => list.kind === "unsupported")
    ? pluginCommands.length > 0
      ? "partial"
      : "unsupported"
    : !lists.some((list) => list.kind === "ok")
      ? pluginCommands.length > 0
        ? "partial"
        : "unavailable"
      : lists.some(
            (list) =>
              list.kind === "unavailable" ||
              (list.kind === "ok" && list.partial),
          )
        ? "partial"
        : "ok";
  return {
    status,
    commands: slashCatalog(
      commands.kind === "ok" ? commands.items : [],
      skills.kind === "ok" ? skills.items : [],
      pluginCommands,
    ),
  };
}
