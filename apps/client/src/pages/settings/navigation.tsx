import { computed, View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  Screen,
  SmoothScroll,
} from "../../components";
import { hoverFade } from "../../components/motion";
import { StatusDot } from "../../components/status-dot";
import { icon, radius, space, weight } from "../../components/tokens";
import { useHost } from "../../services/host";
import { uiText, useText } from "../../i18n";
import { SettingsHostPicker } from "./host-picker";
import { useFeatures } from "../../services/features";
import {
  sections,
  settingSectionsOf,
  type SettingsSection,
  type useSettingsOverview,
} from "./overview";

const groups = {
  Agents: "settingsExecution",
  "Custom agents": "settingsExecution",
  "MCP servers": "settingsExecution",
  Skills: "settingsExecution",
  Plugins: "settingsExecution",
  Machines: "settingsConnections",
  Logs: "settingsConnections",
  Runtimes: "settingsConnections",
  Messaging: "settingsConnections",
  "Remote access": "settingsConnections",
  Chats: "settingsWork",
  Memory: "settingsWork",
  Tasks: "settingsWork",
  Workspaces: "settingsWork",
  Usage: "settingsExecution",
  Archived: "settingsWork",
  Notifications: "settingsPreferences",
  Appearance: "settingsPreferences",
  Beta: "settingsPreferences",
  Update: "settingsPreferences",
} as const satisfies Record<SettingsSection, string>;

type Scope = ReturnType<typeof useSettingsOverview>["scope"];
type Group =
  | (typeof groups)[SettingsSection]
  | "sshHostLabel"
  | "settingsTools";

function groupOf(name: SettingsSection, scope: Scope): Group {
  if (scope.includes(name)) return "sshHostLabel";
  if (groups[name] === "settingsExecution" && scope.includes("Agents"))
    return "settingsTools";
  return groups[name];
}

export function settingsGroup(name: SettingsSection, scope: Scope) {
  return uiText(groupOf(name, scope));
}

export function useSectionTitle() {
  const host = useHost();
  const text = useText();
  return (name: SettingsSection) =>
    name === "Agents" && host.can("agents.resolveRuntime")
      ? uiText("leader")
      : text(sections.find(([key]) => key === name)![2]);
}

export const settingsNavWidth = 220;
const tabletNavWidth = 192;
const navRow = 32;
const phoneNavRow = 48;
export function SettingsNavigation(props: {
  current?: SettingsSection;
  scope: Scope;
  phone: boolean;
  summary: ReturnType<typeof useSettingsOverview>["summary"];
  onSelect: (section: SettingsSection) => void;
}) {
  const c = colors();
  const layout = Screen();
  const sectionTitle = useSectionTitle();
  // The sections the host has (`settingSectionsOf` leaves out the rest), read as the host says.
  const features = useFeatures();
  const host = useHost();
  const available = computed(() => {
    const items = settingSectionsOf(
      features,
      host.can("agents.resolveRuntime") && host.can("agents.update"),
    );
    const withPicker = props.scope.enabled();
    const order: Group[] = withPicker
      ? [
          "sshHostLabel",
          props.scope.includes("Agents")
            ? "settingsTools"
            : "settingsExecution",
          "settingsConnections",
          "settingsWork",
          "settingsPreferences",
        ]
      : [...new Set(Object.values(groups))];
    return order.flatMap((group) => {
      const entries = items.filter(
        ([name]) => groupOf(name, props.scope) === group,
      );
      return entries.length ? [{ group, entries }] : [];
    });
  });
  // The design writes warnings in the warning ink and errors in muted ink
  // next to a red square: red is only for the mark.
  const summaryTone = (section: SettingsSection) => {
    const tone = props.summary(section).tone;
    return tone === "red" ? "mutedInk" : (tone ?? "muted");
  };
  // Beside a section on a computer it is the page's column in the page's sizes (regular: a 16
  // icon, body text); on a phone it is the page.
  return (
    <SmoothScroll
      style={
        props.phone
          ? grow
          : {
              width: layout() === "tablet" ? tabletNavWidth : settingsNavWidth,
              backgroundColor: c().surface,
              flexShrink: 0,
              borderRightWidth: 1,
              borderColor: c().border,
            }
      }
      scrollbar={false}
    >
      <View
        style={{
          paddingHorizontal: props.phone ? 0 : space[8],
          paddingTop: props.phone ? 0 : space[8],
          paddingBottom: props.phone ? space[24] : space[24],
          gap: props.phone ? 0 : space[2],
        }}
      >
        <Each of={available()} key={(entry) => entry.group}>
          {(group, index) => (
            <>
              <View
                style={{
                  paddingHorizontal: props.phone ? space[16] : space[12],
                  paddingTop:
                    index() === 0
                      ? props.phone
                        ? space[12]
                        : space[4]
                      : space[16],
                  paddingBottom: space[4],
                }}
              >
                <Label variant="caption" tone="muted" weight={weight.medium}>
                  {uiText(group().group)}
                </Label>
              </View>
              <If when={group().group === "sshHostLabel"}>
                <View
                  style={
                    props.phone
                      ? undefined
                      : {
                          paddingHorizontal: space[4],
                          paddingBottom: space[4],
                        }
                  }
                >
                  <SettingsHostPicker scope={props.scope} phone={props.phone} />
                </View>
              </If>
              <Each of={group().entries} key={(item) => item[0]}>
                {(item) => {
                  const selected = () => props.current === item()[0];
                  const itemSummary = () => props.summary(item()[0]);
                  return (
                    <View
                      role="button"
                      accessibilityLabel={sectionTitle(item()[0])}
                      accessibilityState={{
                        selected: selected(),
                      }}
                      onPress={() => props.onSelect(item()[0])}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      hoverStyle={{
                        backgroundColor: selected()
                          ? c().selected
                          : c().selectedSoft,
                      }}
                      style={{
                        ...row,
                        ...hoverFade(),
                        height: props.phone ? phoneNavRow : navRow,
                        paddingHorizontal: props.phone ? space[16] : space[12],
                        gap: props.phone ? space[12] : space[8],
                        // Inset in its column off a phone, so it has a corner; a phone's rows run edge to edge.
                        borderRadius: props.phone ? 0 : radius.md,
                        borderBottomWidth: props.phone ? 1 : 0,
                        borderColor: c().border,
                        backgroundColor: selected() ? c().selected : undefined,
                        cursor: "pointer",
                      }}
                    >
                      <Icon
                        name={item()[1]}
                        size={icon.md}
                        tone={!props.phone && selected() ? "ink" : "muted"}
                      />
                      <Label
                        variant={props.phone ? "body" : "small"}
                        weight={selected() ? weight.strong : weight.regular}
                        lines={1}
                        style={{ flex: 1, minWidth: 0 }}
                        tone={props.phone || selected() ? "ink" : "mutedInk"}
                      >
                        {sectionTitle(item()[0])}
                      </Label>
                      <If
                        when={
                          !props.phone &&
                          (itemSummary().tone === "warning" ||
                            itemSummary().tone === "red")
                        }
                      >
                        <StatusDot
                          color={c()[itemSummary().tone!]}
                          failed={itemSummary().tone === "red"}
                        />
                      </If>
                      <If when={props.phone}>
                        <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                          <If when={itemSummary().tone}>
                            <StatusDot
                              color={c()[itemSummary().tone!]}
                              failed={itemSummary().tone === "red"}
                            />
                          </If>
                          <Label variant="small" tone={summaryTone(item()[0])}>
                            {itemSummary().text}
                          </Label>
                        </View>
                        <Icon name="right" tone="muted" size={icon.md} />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </>
          )}
        </Each>
      </View>
    </SmoothScroll>
  );
}
