import type { HostPluginView } from "@yuki/client-contracts";
import type { SettingsSection } from "./overview";
import { View, type JSX } from "nsh";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { uiText } from "../../i18n";
import {
  capabilityLabel,
  pluginDescription,
  pluginIcon,
  usePluginSettings,
} from "./plugin-settings";
import {
  SettingCell,
  SettingGroup,
  Button,
  colors,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
  StatusDot,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  ToggleSwitch,
} from "../../ui";

import { SettingsPageContainer, SettingsPageHeader } from "./layout";
import { emptyStyle } from "./section";

function managedTargetSection(
  managedBy: string | undefined,
): SettingsSection | undefined {
  if (managedBy === "memory") {
    return "Memory";
  }
  return undefined;
}

function PluginGlyph(props: { id: string; enabled: boolean }): JSX.Element {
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
}): JSX.Element {
  const c = colors();
  const targetSection = () => managedTargetSection(props.plugin.managedBy);
  const canJump = (): boolean =>
    Boolean(targetSection() && props.onOpenSection);
  const description = (): string => pluginDescription(props.plugin);

  const managedAction = (): JSX.Element => (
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
        size={props.phone === true ? control.md : control.sm}
        onPress={() => {
          const target = targetSection();
          if (target) {
            props.onOpenSection?.(target);
          }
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
              {props.plugin.name}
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
              label={props.plugin.name}
              checked={props.plugin.enabled}
              disabled={props.busy}
              onChange={props.onToggle}
            />
          </View>
        </If>
        <If when={!props.plugin.toggleable && props.phone !== true}>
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
}): JSX.Element {
  const { load, busy, plugins, enabledCount, groups, toggle } =
    usePluginSettings();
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
