import type { HostPluginView } from "@yuki/client-contracts";
import type { Wire } from "../pipe/wire-service";
import type { Settings } from "../settings";
import { op, publish, Refusal } from "../wire";
import type { HostPluginManager } from "./manager";

const PLUGIN_ENABLED_PREFIX = "plugins.enabled.";

function settingKey(pluginId: string): string {
  return `${PLUGIN_ENABLED_PREFIX}${pluginId}`;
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
 * explicit user preferences, and expose `plugins` state + `plugins.list` / `plugins.setEnabled`.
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
    if (!status.toggleable) continue;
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
    wire.pushNow("plugins");
  };

  const offs: (() => void)[] = [
    plugins.onChange(push),
    publish(wire, "plugins", {
      list: (): HostPluginView[] => plugins.list(),
    }),
    op(
      wire,
      "plugins",
      "list",
      () => ({
        plugins: plugins.list(),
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
          current.managedBy
            ? `Plugin "${current.name}" is managed in ${current.managedBy} settings.`
            : `Plugin "${current.name}" cannot be toggled directly.`,
        );
      }
      return await serializeToggle(pluginId, async () => {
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
  ];

  return () => {
    for (const off of offs.reverse()) off();
  };
}
