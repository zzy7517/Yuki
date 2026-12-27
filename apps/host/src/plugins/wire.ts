import type {
  HostPluginView,
  PluginActionContext,
  PluginActionView,
} from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Settings } from "../settings";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import type { HostPluginManager } from "./manager";
import { isRecord } from "@yuki/json";

const PLUGIN_ENABLED_PREFIX = "plugins.enabled.";

function settingKey(pluginId: string): string {
  return `${PLUGIN_ENABLED_PREFIX}${pluginId}`;
}

function parseActionContext(raw: unknown): PluginActionContext {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isRecord(raw)) {
    throw new TypeError("context must be an object");
  }
  const obj = raw;
  const out: PluginActionContext = {};
  if (typeof obj.taskId === "string" && obj.taskId.trim() !== "") {
    out.taskId = obj.taskId.trim();
  }
  if (
    typeof obj.conversationId === "string" &&
    obj.conversationId.trim() !== ""
  ) {
    out.conversationId = obj.conversationId.trim();
  }
  if (typeof obj.directoryId === "string" && obj.directoryId.trim() !== "") {
    out.directoryId = obj.directoryId.trim();
  }
  if (typeof obj.projectId === "string" && obj.projectId.trim() !== "") {
    out.projectId = obj.projectId.trim();
  }
  if (typeof obj.path === "string" && obj.path.trim() !== "") {
    out.path = obj.path;
  }
  if (typeof obj.committed === "string" && obj.committed.trim() !== "") {
    out.committed = obj.committed;
  }
  if (obj.from === null || typeof obj.from === "string") {
    out.from = obj.from;
  }
  if (typeof obj.hunk === "number" && Number.isInteger(obj.hunk)) {
    out.hunk = obj.hunk;
  }
  if (typeof obj.startRow === "number" && Number.isInteger(obj.startRow)) {
    out.startRow = obj.startRow;
  }
  if (typeof obj.endRow === "number" && Number.isInteger(obj.endRow)) {
    out.endRow = obj.endRow;
  }
  if (typeof obj.line === "number" && Number.isInteger(obj.line)) {
    out.line = obj.line;
  }
  if (typeof obj.snippet === "string") {
    out.snippet = obj.snippet;
  }
  if (typeof obj.lineRange === "string") {
    out.lineRange = obj.lineRange;
  }
  if (typeof obj.args === "string") {
    out.args = obj.args;
  }
  if (typeof obj.agentId === "string" && obj.agentId.trim() !== "") {
    out.agentId = obj.agentId.trim();
  }
  if (typeof obj.force === "boolean") {
    out.force = obj.force;
  }
  return out;
}

export interface PluginsWireDeps {
  wire: Wire;
  plugins: HostPluginManager;
  settings: Settings;
  /** Default enabled state for toggleable plugins when the user has never explicitly set one. */
  defaultEnabled?: Readonly<Record<string, boolean>>;
  warn: (line: string) => void;
}

/**
 * Restore persisted enabled states for toggleable host plugins without overwriting
 * explicit user preferences, and expose `plugins` state (`list` + `actions`) plus
 * `plugins.list` / `plugins.setEnabled` / `plugins.invokeAction` / `plugins.runSlash`.
 */
export function registerPluginsWire({
  wire,
  plugins,
  settings,
  defaultEnabled = {},
  warn,
}: PluginsWireDeps): () => void {
  const toggleLocks = new Map<string, Promise<void>>();
  const serializeToggle = <T>(
    pluginId: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    const prev = toggleLocks.get(pluginId);
    const run = prev === undefined ? work() : prev.then(work, work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    toggleLocks.set(pluginId, settled);
    void settled.finally(() => {
      if (toggleLocks.get(pluginId) === settled) {
        toggleLocks.delete(pluginId);
      }
    });
    return run;
  };

  for (const status of plugins.list()) {
    if (!status.toggleable) {
      continue;
    }
    const key = settingKey(status.id);
    const saved = settings.get(key);
    const shouldEnable =
      typeof saved === "boolean"
        ? saved
        : settings.has(key)
          ? false
          : defaultEnabled[status.id] === true;
    if (shouldEnable && !plugins.isEnabled(status.id)) {
      void plugins.enable(status.id).catch((error) => {
        warn(
          `[plugins] failed to enable ${status.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  }

  const push = (): void => {
    // Publish only after a toggle has settled, never midway through registration.
    wire.publishOperations();
    wire.pushNow("plugins");
  };

  const offs: (() => void)[] = [
    plugins.onChange(push),
    publish(wire, "plugins", {
      list: (): HostPluginView[] => plugins.list(),
      actions: (): PluginActionView[] => plugins.listActions(),
    }),
    op(
      wire,
      "plugins",
      "list",
      () => ({
        plugins: plugins.list(),
        actions: plugins.listActions(),
      }),
      { unordered: true },
    ),
    op(wire, "plugins", "setEnabled", async (args) => {
      const pluginId = args.string("pluginId").trim();
      const enabled = args.optionalBoolean("enabled");
      if (enabled === undefined) {
        throw new TypeError("plugins.setEnabled needs enabled");
      }
      const current = plugins.get(pluginId);
      if (!current) {
        throw new Refusal("unknown_plugin", `Unknown plugin: ${pluginId}`);
      }
      if (!current.toggleable) {
        throw new Refusal(
          "plugin_managed",
          current.managedBy !== undefined && current.managedBy !== ""
            ? `Plugin "${current.name}" is managed in ${current.managedBy} settings.`
            : `Plugin "${current.name}" cannot be toggled directly.`,
        );
      }
      return serializeToggle(pluginId, async () => {
        if (enabled) {
          await plugins.enable(pluginId);
        } else {
          await plugins.disable(pluginId);
        }
        settings.set(settingKey(pluginId), plugins.isEnabled(pluginId));
        const updated = plugins.get(pluginId);
        if (!updated) {
          throw new Refusal("unknown_plugin", `Unknown plugin: ${pluginId}`);
        }
        return { plugin: updated };
      });
    }),
    op(
      wire,
      "plugins",
      "invokeAction",
      async (args) => {
        const actionId = args.string("actionId").trim();
        const context = parseActionContext(args.raw("context"));
        return plugins.invokeAction(actionId, context);
      },
      { unordered: true },
    ),
    op(
      wire,
      "plugins",
      "runSlash",
      async (args) => {
        const command = args.string("command");
        const context = parseActionContext(args.raw("context"));
        return plugins.runSlash(command, context);
      },
      { unordered: true },
    ),
  ];

  return () => {
    for (const off of offs.toReversed()) {
      off();
    }
  };
}
