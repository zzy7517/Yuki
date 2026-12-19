import { classic, corner, Skin } from "../../components/window-style";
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
import { StatusDot } from "../../components/status-dot";
import { chosenEdge } from "../../components/theme";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { useFeatures } from "../../services/features";
import {
  settingSectionsOf,
  type SettingsSection,
  type useSettingsOverview,
} from "./overview";

const groups = {
  Agents: "settingsExecution",
  "MCP servers": "settingsExecution",
  Skills: "settingsExecution",
  Machines: "settingsConnections",
  Runtimes: "settingsConnections",
  "SSH hosts": "settingsConnections",
  Messaging: "settingsConnections",
  Chats: "settingsWork",
  Tasks: "settingsWork",
  Workspaces: "settingsWork",
  Usage: "settingsExecution",
  Archived: "settingsWork",
  Notifications: "settingsPreferences",
  Appearance: "settingsPreferences",
  Update: "settingsPreferences",
} as const satisfies Record<SettingsSection, string>;

export function settingsGroup(name: SettingsSection) {
  return uiText(groups[name]);
}

const navWidth = 192;
const navRow = 32;
const phoneNavRow = 48;
export function SettingsNavigation(props: {
  current?: SettingsSection;
  phone: boolean;
  summary: ReturnType<typeof useSettingsOverview>["summary"];
  onSelect: (section: SettingsSection) => void;
}) {
  const c = colors();
  const skin = Skin();
  const text = useText();
  // The sections the host has (`settingSectionsOf` leaves out the rest), read as the host says.
  const features = useFeatures();
  const available = computed(() => {
    const items = settingSectionsOf(features);
    return [...new Set(Object.values(groups))].flatMap((group) => {
      const entries = items.filter(([name]) => groups[name] === group);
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
              backgroundColor: classic(skin()) ? c().canvas : c().surface,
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
          gap: props.phone || classic(skin()) ? 0 : space[2],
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
              <Each of={group().entries} key={(item) => item[0]}>
                {(item) => (
                  <View
                    role="button"
                    accessibilityLabel={text(item()[2])}
                    accessibilityState={{
                      selected: props.current === item()[0],
                    }}
                    onPress={() => props.onSelect(item()[0])}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    hoverStyle={{ backgroundColor: c().selectedSoft }}
                    style={{
                      ...row,
                      height: props.phone
                        ? phoneNavRow
                        : classic(skin())
                          ? control.md
                          : navRow,
                      paddingHorizontal: props.phone ? space[16] : space[12],
                      gap: props.phone ? space[12] : space[8],
                      // Inset in its column off a phone, so it has a corner; a phone's rows run edge to edge.
                      borderRadius: props.phone ? 0 : corner(skin(), "md"),
                      borderBottomWidth: props.phone ? 1 : 0,
                      borderColor: c().border,
                      ...(!props.phone && classic(skin())
                        ? chosenEdge(
                            c(),
                            props.current === item()[0],
                            space[12],
                          )
                        : {}),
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
                          ? weight.medium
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
                      {text(item()[2])}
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
