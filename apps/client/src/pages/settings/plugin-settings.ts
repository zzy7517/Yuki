import type {
  HostPluginCapability,
  HostPluginView,
} from "@yuki/client-contracts";
import type { IconName } from "../../ui/icons";
import { computed, signal } from "nsh";
import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { RETIRED_PLUGIN_IDS } from "../../plugins";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { problemText } from "../../services/problem-text";

const marketPluginId = "yuki.market-watch";

export function pluginIcon(id: string): IconName {
  if (id === marketPluginId) {
    return "trend";
  }
  if (id === "yuki.generative-ui") {
    return "panel";
  }
  if (id === "yuki.memory-log") {
    return "database";
  }
  if (id === "yuki.code-review") {
    return "search";
  }
  return "plugins";
}

export function pluginDescription(plugin: HostPluginView): string {
  if (plugin.id === marketPluginId) {
    return uiText("pluginsMarketDescription");
  }
  if (plugin.id === "yuki.generative-ui") {
    return uiText("pluginsGenerativeUiDescription");
  }
  if (plugin.id === "yuki.memory-log") {
    return uiText("pluginsMemoryLogDescription");
  }
  if (plugin.id === "yuki.code-review") {
    return uiText("pluginsCodeReviewDescription");
  }
  return plugin.description;
}

export function capabilityLabel(capability: HostPluginCapability): string {
  switch (capability) {
    case "mcp:tools":
      return uiText("pluginsCapMcpTools");
    case "prompt:note":
      return uiText("pluginsCapPromptNote");
    case "storage:own":
      return uiText("pluginsCapStorage");
    case "history:read":
      return uiText("pluginsCapHistory");
    case "wire:ops":
      return uiText("pluginsCapWireOps");
    case "ui:actions":
      return uiText("pluginsCapUiActions");
    case "events:read":
      return uiText("pluginsCapEventsRead");
    case "workspace:read":
      return uiText("pluginsCapWorkspaceRead");
    case "review:session":
      return uiText("pluginsCapReviewSession");
    default:
      return "";
  }
}

interface PluginSettings {
  load: ReturnType<typeof useLoadState>;
  busy: () => Partial<Record<string, boolean>>;
  plugins: () => HostPluginView[];
  enabledCount: () => number;
  groups: () => { id: string; title: string; items: HostPluginView[] }[];
  toggle: (plugin: HostPluginView, next: boolean) => Promise<void>;
}

export function usePluginSettings(): PluginSettings {
  const host = useHost();
  follow(() => "plugins");
  const load = useLoadState({
    targets: () => ["plugins"],
    op: "plugins.setEnabled",
  });
  const busy = signal<Partial<Record<string, boolean>>>({});
  // An older host may still advertise retired built-in plugins.
  const plugins = computed(() =>
    host
      .list<HostPluginView>("plugins")
      .filter((item) => !RETIRED_PLUGIN_IDS.has(item.id)),
  );
  const enabledCount = (): number =>
    plugins().filter((item) => item.enabled).length;
  const groups = computed(() => {
    const items = plugins();
    return [
      {
        id: "plugins-session-group",
        title: uiText("pluginsSessionGroup"),
        items: items.filter(
          (item) => item.toggleable && item.id !== marketPluginId,
        ),
      },
      {
        id: "plugins-tools-group",
        title: uiText("pluginsToolsGroup"),
        items: items.filter(
          (item) => item.toggleable && item.id === marketPluginId,
        ),
      },
      {
        id: "plugins-managed-group",
        title: uiText("pluginsManagedGroup"),
        items: items.filter((item) => !item.toggleable),
      },
    ].filter((group) => group.items.length > 0);
  });

  async function toggle(plugin: HostPluginView, next: boolean): Promise<void> {
    if (busy()[plugin.id] === true || !plugin.toggleable) {
      return;
    }
    busy.update((prev) => ({ ...prev, [plugin.id]: true }));
    try {
      await host.call("plugins", "setEnabled", {
        pluginId: plugin.id,
        enabled: next,
      });
    } catch (error) {
      showToast({
        title: uiText("pluginsToggleFailed"),
        body: problemText(error),
        tone: "red",
      });
    } finally {
      busy.update((prev) => ({ ...prev, [plugin.id]: false }));
    }
  }

  return { load, busy, plugins, enabledCount, groups, toggle };
}
