import { computed, View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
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
  "Quick messages": "settingsWork",
  Memory: "settingsWork",
  Tasks: "settingsWork",
  Workspaces: "settingsWork",
  Usage: "settingsExecution",
  Archived: "settingsWork",
  Notifications: "settingsPreferences",
  Appearance: "settingsPreferences",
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

const navWidth = 192;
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
              width: navWidth,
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
          padding: props.phone ? 0 : space[8],
          gap: props.phone ? 0 : space[2],
        }}
      >
        <Each of={available()} key={(entry) => entry.group}>
          {(group) => (
            <>
              <View
                style={{
                  paddingHorizontal: props.phone ? space[16] : space[12],
                  paddingTop: space[12],
                  paddingBottom: space[4],
                }}
              >
                <Label variant="caption" tone="muted" weight={weight.medium}>
                  {uiText(group().group)}
                </Label>
              </View>
              <If when={group().group === "sshHostLabel"}>
                <SettingsHostPicker scope={props.scope} phone={props.phone} />
              </If>
              <Each of={group().entries} key={(item) => item[0]}>
                {(item) => (
                  <View
                    role="button"
                    accessibilityLabel={sectionTitle(item()[0])}
                    accessibilityState={{
                      selected: props.current === item()[0],
                    }}
                    onPress={() => props.onSelect(item()[0])}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    hoverStyle={{
                      backgroundColor:
                        props.current === item()[0]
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
                      backgroundColor:
                        props.current === item()[0] ? c().selected : undefined,
                      cursor: "pointer",
                    }}
                  >
                    <Icon
                      name={item()[1]}
                      tone={
                        !props.phone && props.current === item()[0]
                          ? "ink"
                          : "muted"
                      }
                    />
                    <Label
                      weight={
                        props.current === item()[0]
                          ? weight.strong
                          : weight.regular
                      }
                      lines={1}
                      style={{ flexShrink: 1, minWidth: 0 }}
                      tone={
                        props.phone || props.current === item()[0]
                          ? "ink"
                          : "mutedInk"
                      }
                    >
                      {sectionTitle(item()[0])}
                    </Label>
                    <If when={props.phone}>
                      <View style={{ flex: 1 }} />
                      <View style={{ ...row, gap: space[4] }}>
                        <If when={props.summary(item()[0]).tone}>
                          <StatusDot
                            color={c()[props.summary(item()[0]).tone!]}
                            failed={props.summary(item()[0]).tone === "red"}
                          />
                        </If>
                        <Label variant="small" tone={summaryTone(item()[0])}>
                          {props.summary(item()[0]).text}
                        </Label>
                      </View>
                      <Icon name="right" tone="muted" size={icon.md} />
                    </If>
                  </View>
                )}
              </Each>
            </>
          )}
        </Each>
      </View>
    </SmoothScroll>
  );
}
