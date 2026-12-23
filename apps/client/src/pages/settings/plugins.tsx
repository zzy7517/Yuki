import type { HostPluginView } from "@yuki/client-contracts";
import { signal, View } from "nsh";
import { grow, Label, row, SmoothScroll } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { showToast } from "../../components/toast";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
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
        when={plugins().length > 0}
        else={
          <EmptyState
            size="page"
            status="empty"
            loading={null}
            error={null}
            empty={{
              title: uiText("pluginsEmpty"),
              description: uiText("hostPluginsHint"),
            }}
          />
        }
      >
        <SettingGroup>
          <Each of={plugins()} key={(item) => item.id}>
            {(item) => (
              <SettingRow
                name={item().name}
                hint={`${item().description} · ${item().capabilities.join(", ")}`}
              >
                <If
                  when={item().toggleable}
                  else={
                    <View style={{ ...row, gap: space[8] }}>
                      <Badge
                        label={
                          item().managedBy === "memory"
                            ? uiText("pluginsManagedInMemory")
                            : uiText("pluginsManagedElsewhere")
                        }
                        tone={item().enabled ? "green" : "neutral"}
                      />
                    </View>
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
      <View style={{ paddingHorizontal: space[16], paddingBottom: space[16] }}>
        <Label variant="caption" tone="muted">
          {uiText("hostPluginsHint")}
        </Label>
      </View>
    </SmoothScroll>
  );
}
