import type {
  HostPluginCapability,
  HostPluginView,
} from "@yuki/client-contracts";
import type { IconName } from "../../components/icons";
import type { SettingsSection } from "./overview";
import { computed, signal, View } from "nsh";
import {
  Button,
  colors,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { StatusDot } from "../../components/status-dot";
import { showToast } from "../../components/toast";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { pixelOfficeView } from "../../plugins/task-views";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { problemText } from "../../services/problem-text";
import { SettingCell, SettingGroup } from "../../ui";
import { ToggleSwitch } from "../../ui/selection-controls";
import { SettingsPageContainer, SettingsPageHeader } from "./layout";
import { emptyStyle } from "./section";

const marketPluginId = "yuki.market-watch";

function pluginIcon(id: string): IconName {
  if (id === marketPluginId) return "trend";
  if (id === pixelOfficeView.id) return pixelOfficeView.icon;
  if (id === "yuki.generative-ui") return "panel";
  if (id === "yuki.memory-log") return "database";
  if (id === "yuki.code-review") return "search";
  if (id === "yuki.diff-explain") return "book";
  if (id === "yuki.triage") return "funnel";
  return "plugins";
}

function pluginDescription(plugin: HostPluginView): string {
  if (plugin.id === marketPluginId) return uiText("pluginsMarketDescription");
  if (plugin.id === pixelOfficeView.id)
    return uiText(pixelOfficeView.description);
  if (plugin.id === "yuki.generative-ui") {
    return uiText("pluginsGenerativeUiDescription");
  }
  if (plugin.id === "yuki.memory-log") {
    return uiText("pluginsMemoryLogDescription");
  }
  if (plugin.id === "yuki.code-review") {
    return uiText("pluginsCodeReviewDescription");
  }
  if (plugin.id === "yuki.diff-explain") {
    return uiText("pluginsDiffExplainDescription");
  }
  if (plugin.id === "yuki.triage") {
    return uiText("pluginsTriageDescription");
  }
  return plugin.description;
}

function capabilityLabel(capability: HostPluginCapability): string {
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
  }
}

function managedTargetSection(
  managedBy: string | undefined,
): SettingsSection | undefined {
  if (managedBy === "memory") return "Memory";
  return undefined;
}

function PluginGlyph(props: { id: string; enabled: boolean }) {
  const c = colors();
  return (
    <View
      style={{
        width: space[32],
        height: space[32],
        borderRadius: radius.md,
        borderWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Icon
        name={pluginIcon(props.id)}
        size={icon.md}
        tone={props.enabled ? "ink" : "faint"}
      />
    </View>
  );
}

function PluginRow(props: {
  plugin: HostPluginView;
  busy: boolean;
  phone?: boolean;
  onToggle: (next: boolean) => void;
  onOpenSection?: (section: SettingsSection) => void;
}) {
  const c = colors();
  const name = () =>
    props.plugin.id === pixelOfficeView.id
      ? uiText(pixelOfficeView.name)
      : props.plugin.name;
  const targetSection = () => managedTargetSection(props.plugin.managedBy);
  const canJump = () => Boolean(targetSection() && props.onOpenSection);
  const description = () => pluginDescription(props.plugin);

  const managedAction = () => (
    <If
      when={canJump()}
      else={
        <Label variant="caption" tone="muted" lines={1}>
          {props.plugin.managedBy === "memory"
            ? uiText("pluginsManagedInMemory")
            : uiText("pluginsManagedElsewhere")}
        </Label>
      }
    >
      <Button
        label={uiText("pluginsOpenMemory")}
        tone="plain"
        size={props.phone ? control.md : control.sm}
        onPress={() => {
          const target = targetSection();
          if (target) props.onOpenSection?.(target);
        }}
      />
    </If>
  );

  return (
    <SettingCell
      testID={`plugin-row-${props.plugin.id}`}
      style={{
        paddingHorizontal: space[16],
        paddingVertical: space[16],
        gap: space[12],
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "flex-start",
          gap: space[12],
        }}
      >
        <PluginGlyph id={props.plugin.id} enabled={props.plugin.enabled} />
        <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
          <View
            style={{
              ...row,
              flexWrap: "wrap",
              gap: space[8],
              alignItems: "center",
            }}
          >
            <Label
              weight={weight.medium}
              tone={props.plugin.enabled ? "ink" : "mutedInk"}
              lines={1}
            >
              {name()}
            </Label>
            <If when={props.plugin.version !== ""}>
              <Label variant="caption" tone="faint" mono lines={1}>
                {`v${props.plugin.version}`}
              </Label>
            </If>
            <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
              <StatusDot color={props.plugin.enabled ? c().green : c().faint} />
              <Label
                variant="caption"
                tone={props.plugin.enabled ? "mutedInk" : "faint"}
                lines={1}
              >
                {uiText(
                  props.plugin.enabled
                    ? "pluginsStatusEnabled"
                    : "pluginsStatusDisabled",
                )}
              </Label>
            </View>
          </View>
          <If when={description() !== ""}>
            <Label variant="small" tone="muted">
              {description()}
            </Label>
          </If>
          <If when={props.plugin.capabilities.length > 0}>
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                gap: space[4],
                paddingTop: space[4],
              }}
            >
              <Each of={props.plugin.capabilities} key={(cap) => cap}>
                {(cap) => (
                  <View
                    style={{
                      paddingHorizontal: space[8],
                      paddingVertical: space[2],
                      borderRadius: radius.sm,
                      borderWidth: border.hair,
                      borderColor: c().border,
                      backgroundColor: c().surface,
                    }}
                  >
                    <Label variant="caption" tone="muted" lines={1}>
                      {capabilityLabel(cap())}
                    </Label>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
        <If when={props.plugin.toggleable}>
          <View style={{ paddingTop: space[4], flexShrink: 0 }}>
            <ToggleSwitch
              label={name()}
              checked={props.plugin.enabled}
              disabled={props.busy}
              onChange={props.onToggle}
            />
          </View>
        </If>
        <If when={!props.plugin.toggleable && !props.phone}>
          <View style={{ paddingTop: space[4], flexShrink: 0 }}>
            {managedAction()}
          </View>
        </If>
      </View>
      <If when={!props.plugin.toggleable && props.phone}>
        <View style={{ ...row, justifyContent: "flex-end" }}>
          {managedAction()}
        </View>
      </If>
    </SettingCell>
  );
}

/**
 * Settings › Plugins. Lists built-in host plugins and toggles user-controlled ones via
 * `plugins.setEnabled`. Plugins managed by a dedicated settings pane (such as SQLite Memory)
 * stay read-only here and link straight to their owning settings pane.
 */
export function PluginsSettings(props: {
  phone?: boolean;
  onOpenSection?: (section: SettingsSection) => void;
}) {
  const host = useHost();
  follow(() => "plugins");
  const load = useLoadState({
    targets: () => ["plugins"],
    op: "plugins.setEnabled",
  });
  const busy = signal<Record<string, boolean>>({});
  const plugins = () => host.list<HostPluginView>("plugins");
  const enabledCount = () => plugins().filter((item) => item.enabled).length;
  const groups = computed(() => {
    const items = plugins();
    return [
      {
        id: "plugins-session-group",
        title: uiText("pluginsSessionGroup"),
        items: items.filter(
          (item) =>
            item.toggleable &&
            item.id !== pixelOfficeView.id &&
            item.id !== marketPluginId,
        ),
      },
      {
        id: "plugins-task-views-group",
        title: uiText("pluginsTaskViewsGroup"),
        items: items.filter(
          (item) => item.toggleable && item.id === pixelOfficeView.id,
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
    <SmoothScroll
      style={grow}
      scrollbar={false}
      testID="plugins-settings-scroll"
    >
      <SettingsPageContainer phone={props.phone}>
        <SettingsPageHeader
          title={uiText("plugins")}
          count={
            load.status() === "ready" && plugins().length > 0
              ? uiText("pluginsEnabledSummary", {
                  enabled: enabledCount(),
                  total: plugins().length,
                })
              : undefined
          }
          description={uiText("hostPluginsHint")}
          phone={props.phone}
        />
        <If
          when={load.status() === "ready" && plugins().length > 0}
          else={
            <EmptyState
              size="page"
              width="narrow"
              style={emptyStyle}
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
          <Each of={groups()} key={(group) => group.id}>
            {(group) => (
              <SettingGroup
                title={groups().length > 1 ? group().title : undefined}
                testID={group().id}
              >
                <Each of={group().items} key={(item) => item.id}>
                  {(item) => (
                    <PluginRow
                      plugin={item()}
                      busy={busy()[item().id] === true}
                      phone={props.phone}
                      onToggle={(next) => void toggle(item(), next)}
                      onOpenSection={props.onOpenSection}
                    />
                  )}
                </Each>
              </SettingGroup>
            )}
          </Each>
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
