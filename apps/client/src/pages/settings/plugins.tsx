import type { HostPluginView } from "@yuki/client-contracts";
import { signal } from "nsh";
import { grow, SmoothScroll } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { problemText } from "../../services/problem-text";
import { SettingGroup, SettingRow } from "../../ui";
import { Badge } from "../../ui/badge";
import { ToggleSwitch } from "../../ui/selection-controls";

/**
 * Settings › Plugins. Lists built-in host plugins and toggles user-controlled ones via
 * `plugins.setEnabled`. Plugins managed by a dedicated settings pane (such as SQLite Memory)
 * stay read-only here to avoid conflicting switches.
 */
export function PluginsSettings() {
  const host = useHost();
  follow(() => "plugins");
  const load = useLoadState({
    targets: () => ["plugins"],
    op: "plugins.setEnabled",
  });
  const busy = signal<Record<string, boolean>>({});
  const plugins = () => host.list<HostPluginView>("plugins");

  async function toggle(plugin: HostPluginView, next: boolean) {
    if (busy()[plugin.id] || !plugin.toggleable) return;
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

  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <If
        when={load.status() === "ready" && plugins().length > 0}
        else={
          <EmptyState
            size="page"
            status={load.shown()}
            loading={<ListSkeleton label={uiText("plugins")} />}
            error={{
              title: uiText("pluginsDidNotLoad"),
              description: load.why(),
              actions: [
                {
                  label: uiText("retry"),
                  icon: "refresh",
                  onPress: load.retry,
                },
              ],
            }}
            empty={{
              title: uiText("pluginsEmpty"),
            }}
          />
        }
      >
        <SettingGroup>
          <Each of={plugins()} key={(item) => item.id}>
            {(item) => (
              <SettingRow name={item().name} hint={item().description}>
                <If
                  when={item().toggleable}
                  else={
                    <Badge
                      label={
                        item().managedBy === "memory"
                          ? uiText("pluginsManagedInMemory")
                          : uiText("pluginsManagedElsewhere")
                      }
                      tone={item().enabled ? "green" : "neutral"}
                    />
                  }
                >
                  <ToggleSwitch
                    label={item().name}
                    checked={item().enabled}
                    disabled={busy()[item().id] === true}
                    onChange={(next) => void toggle(item(), next)}
                  />
                </If>
              </SettingRow>
            )}
          </Each>
        </SettingGroup>
      </If>
    </SmoothScroll>
  );
}
